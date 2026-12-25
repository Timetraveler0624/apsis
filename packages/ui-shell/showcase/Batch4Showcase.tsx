import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { createShellTranslator } from '../src/client/i18n.ts'
import { ApsisMetalContextKeeper } from '../src/client/fx/index.ts'
import {
  createWindowEnvironmentStore,
  WindowEnvironmentProvider,
} from '../src/client/home/index.ts'
import {
  ApsisLeftRail,
  type NavigationCharacterItem,
} from '../src/client/navigation/index.ts'
import {
  APSIS_THEME_CATALOG,
  AppearanceProvider,
  ApsisSettingsPage,
  createAppearanceStore,
  SETTINGS_SECTION_IDS,
  type ApsisThemeId,
  type MockSettingsScenario,
  type SettingsSectionId,
} from '../src/client/settings/index.ts'
import { createMockSettingsAdapter } from '../src/client/settings/mock-adapters.ts'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.tsx'
import {
  DEFAULT_SHELL_METRICS,
  readShellMetrics,
  resolveShellGeometry,
  type ApsisLayoutState,
  type ShellMetrics,
} from '../src/client/shell/layout-store.ts'
import styles from './Batch4Showcase.module.css'

const SCENARIO_LIST: readonly MockSettingsScenario[] = [
  'default',
  'loading',
  'error',
  'desktop',
  'browser',
  'downloading',
]

const VALID_THEMES = new Set<string>(APSIS_THEME_CATALOG.map(t => t.id))
const VALID_SECTIONS = new Set<string>(SETTINGS_SECTION_IDS)
const VALID_SCENARIOS = new Set<string>(SCENARIO_LIST)

const FIXED_NOW_MS = new Date(2026, 11, 2, 11, 30, 0).getTime()

const MOCK_RAIL_CHARACTERS: readonly NavigationCharacterItem[] = [
  {
    agentId: 'nova',
    displayName: 'Nova',
    initial: 'N',
    presence: 'awake',
    runningCount: 0,
    sessionCount: 4,
    latestSessionId: 's_nova_1',
    hasUnread: false,
  },
  {
    agentId: 'atlas',
    displayName: 'Atlas',
    initial: 'A',
    presence: 'solo',
    runningCount: 0,
    sessionCount: 3,
    latestSessionId: 's_atlas_1',
    hasUnread: false,
  },
]

function parseInitialParams(): {
  readonly section: SettingsSectionId
  readonly scenario: MockSettingsScenario
  readonly theme: ApsisThemeId
  readonly locale: 'zh' | 'en'
  readonly realWeather: boolean
  readonly showControls: boolean
} {
  if (typeof window === 'undefined') {
    return {
      section: 'appearance',
      scenario: 'default',
      theme: 'nord',
      locale: 'zh',
      realWeather: false,
      showControls: false,
    }
  }
  const params = new URLSearchParams(window.location.search)
  const rawSection = params.get('section') ?? 'appearance'
  const rawScenario = params.get('scenario') ?? 'default'
  const rawTheme = params.get('theme') ?? 'nord'
  const rawLocale = params.get('locale') ?? 'zh'
  const isCapture = params.get('capture') === '1'
  const controlsParam = params.get('controls')

  return {
    section: VALID_SECTIONS.has(rawSection) ? (rawSection as SettingsSectionId) : 'appearance',
    scenario: VALID_SCENARIOS.has(rawScenario) ? (rawScenario as MockSettingsScenario) : 'default',
    theme: VALID_THEMES.has(rawTheme) ? (rawTheme as ApsisThemeId) : 'nord',
    locale: rawLocale === 'en' ? 'en' : 'zh',
    realWeather: params.get('realWeather') === '1',
    showControls: !isCapture && controlsParam !== '0',
  }
}

export function Batch4Showcase(): ReactNode {
  const initial = useMemo(() => parseInitialParams(), [])

  const [section, setSection] = useState<SettingsSectionId>(initial.section)
  const [scenario, setScenario] = useState<MockSettingsScenario>(initial.scenario)
  const [initialLocale, setInitialLocale] = useState<'zh' | 'en'>(initial.locale)
  const [seedTheme, setSeedTheme] = useState<ApsisThemeId>(initial.theme)

  const shellRef = useRef<HTMLDivElement>(null)
  const [appWidth, setAppWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1360,
  )
  const [metrics, setMetrics] = useState<ShellMetrics>(DEFAULT_SHELL_METRICS)

  interface ShowcaseBundle {
    readonly appearanceStore: ReturnType<typeof createAppearanceStore>
    readonly windowEnvironmentStore: ReturnType<typeof createWindowEnvironmentStore>
    readonly adapter: ReturnType<typeof createMockSettingsAdapter>
  }

  const [bundle, setBundle] = useState<ShowcaseBundle | null>(null)

  useEffect(() => {
    const syncSize = (): void => {
      const el = shellRef.current
      if (el) {
        setMetrics(readShellMetrics(el))
        const w = el.getBoundingClientRect().width
        if (w > 0) setAppWidth(w)
      } else if (typeof window !== 'undefined') {
        setAppWidth(window.innerWidth)
      }
    }
    syncSize()
    window.addEventListener('resize', syncSize)
    return () => window.removeEventListener('resize', syncSize)
  }, [bundle])

  useEffect(() => {
    const appearanceStore = createAppearanceStore({
      storage: null,
      doc: typeof document !== 'undefined' ? document : null,
      initialThemeId: seedTheme,
      queryLocalFonts: async () => [
        { family: 'Microsoft YaHei UI' },
        { family: 'PingFang SC' },
        { family: 'LXGW WenKai Screen' },
        { family: 'JetBrains Mono' },
        { family: 'Cascadia Code' },
        { family: 'Sarasa Gothic SC' },
        { family: '思源黑体' },
      ],
    })
    const windowEnvironmentStore = createWindowEnvironmentStore({
      storage: null,
      now: () => FIXED_NOW_MS,
      seed: 42,
    })
    if (initial.realWeather) {
      windowEnvironmentStore.setWeatherMode('real')
    }
    const adapter = createMockSettingsAdapter(scenario, {
      appearanceStore,
      windowEnvironmentStore,
      initialLocale,
      nowMs: FIXED_NOW_MS,
    })
    const nextBundle: ShowcaseBundle = { appearanceStore, windowEnvironmentStore, adapter }
    setBundle(nextBundle)
    return () => {
      adapter.dispose()
      windowEnvironmentStore.dispose()
      appearanceStore.dispose()
    }
  }, [scenario, seedTheme, initialLocale, initial.realWeather])

  const noopSubscribe = useCallback(() => () => {}, [])
  const fallbackLocaleSnapshot = useMemo(
    () => ({ active: initialLocale, locales: [] as readonly { readonly id: string; readonly label: string }[] }),
    [initialLocale],
  )
  const fallbackAppearanceSnapshot = useMemo(
    () => ({ themeId: seedTheme }),
    [seedTheme],
  )

  const localeState = useSyncExternalStore(
    bundle ? bundle.adapter.appearance.locale.subscribe : noopSubscribe,
    bundle ? bundle.adapter.appearance.locale.getSnapshot : () => fallbackLocaleSnapshot,
    bundle ? bundle.adapter.appearance.locale.getSnapshot : () => fallbackLocaleSnapshot,
  )
  const appearanceState = useSyncExternalStore(
    bundle ? bundle.appearanceStore.state.subscribe : noopSubscribe,
    bundle ? bundle.appearanceStore.state.getSnapshot : () => fallbackAppearanceSnapshot,
    bundle ? bundle.appearanceStore.state.getSnapshot : () => fallbackAppearanceSnapshot,
  )

  const activeLocale: 'zh' | 'en' = localeState.active.toLowerCase().startsWith('en') ? 'en' : 'zh'
  const t = useMemo(() => createShellTranslator(activeLocale), [activeLocale])

  const layoutState: ApsisLayoutState = useMemo(
    () => ({
      appWidth,
      sidebarCollapsed: true,
      drawerOpen: false,
      rightbarOpen: false,
      rightbarFullscreen: false,
      rightbarWidth: 324,
      rightbarExitPhase: 'idle',
      pendingCollapseRightbar: false,
      panelInfo: {
        activePanelId: 'apsis-settings',
        registeredPanelIds: ['conversation', 'apsis-settings'],
      },
      posture: 'page',
      spatialRailEnabled: true,
      drawerPinned: false,
      floatingDrawerOpen: false,
      rightbarCardMode: 'docked-wing',
    }),
    [appWidth],
  )

  const geometry = useMemo(
    () => resolveShellGeometry(layoutState, metrics),
    [layoutState, metrics],
  )

  const noop = useCallback(() => {}, [])

  const railContent = useMemo(
    () => (
      <ApsisLeftRail
        activeId="settings"
        characters={MOCK_RAIL_CHARACTERS}
        drawerOpen={false}
        onSelectHome={noop}
        onSelectAtlas={noop}
        onSelectCharacter={noop}
        onSelectLounge={noop}
        onSelectMemory={noop}
        onSelectSettings={noop}
        t={t}
      />
    ),
    [noop, t],
  )

  if (!bundle) return null

  return (
    <div
      className={styles.stage}
      data-apsis-batch4-showcase="true"
      data-apsis-showcase-section={section}
      data-apsis-showcase-scenario={scenario}
    >
      <ApsisMetalContextKeeper />
      <AppearanceProvider store={bundle.appearanceStore}>
        <WindowEnvironmentProvider store={bundle.windowEnvironmentStore}>
          <ApsisShellView
            geometry={geometry}
            metrics={metrics}
            posture="page"
            drawerOpen={false}
            dragging={false}
            animateLayout={false}
            shellRef={shellRef}
            onCloseDrawer={noop}
            onRightbarResizeStart={noop}
            onRightbarResizeDelta={noop}
            onRightbarResizeEnd={noop}
            sidebarContent={null}
            railContent={railContent}
            mainContent={
              <ApsisSettingsPage
                adapter={bundle.adapter}
                activeSection={section}
                onSectionChange={setSection}
                onClose={noop}
                t={t}
              />
            }
            rightbarContent={null}
            bottomContent={null}
            leadingContent={null}
            overlayContent={null}
            t={t}
          />
        </WindowEnvironmentProvider>
      </AppearanceProvider>

      {initial.showControls && (
        <div className={styles.devBar} data-apsis-showcase-devbar="true">
          <label className={styles.devGroup}>
            <span className={styles.devLabel}>Section</span>
            <select
              className={styles.devSelect}
              value={section}
              onChange={e => setSection(e.target.value as SettingsSectionId)}
            >
              {SETTINGS_SECTION_IDS.map(id => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.devGroup}>
            <span className={styles.devLabel}>Scenario</span>
            <select
              className={styles.devSelect}
              value={scenario}
              onChange={e => setScenario(e.target.value as MockSettingsScenario)}
            >
              {SCENARIO_LIST.map(sc => (
                <option key={sc} value={sc}>
                  {sc}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.devGroup}>
            <span className={styles.devLabel}>Theme</span>
            <select
              className={styles.devSelect}
              value={appearanceState.themeId}
              onChange={e => {
                const next = e.target.value as ApsisThemeId
                setSeedTheme(next)
                bundle.appearanceStore.setThemeId(next)
              }}
            >
              {APSIS_THEME_CATALOG.map(th => (
                <option key={th.id} value={th.id}>
                  {th.id}
                </option>
              ))}
            </select>
          </label>
          <div className={styles.devGroup}>
            <button
              type="button"
              className={`${styles.devBtn} ${activeLocale === 'zh' ? styles.devBtnActive : ''}`}
              onClick={() => {
                setInitialLocale('zh')
                bundle.adapter.appearance.setLocale('zh')
              }}
            >
              中文
            </button>
            <button
              type="button"
              className={`${styles.devBtn} ${activeLocale === 'en' ? styles.devBtnActive : ''}`}
              onClick={() => {
                setInitialLocale('en')
                bundle.adapter.appearance.setLocale('en')
              }}
            >
              EN
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
