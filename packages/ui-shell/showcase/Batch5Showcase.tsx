import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { ApsisMetalContextKeeper } from '../src/client/fx/index.ts'
import {
  createWindowEnvironmentStore,
  WindowEnvironmentProvider,
} from '../src/client/home/index.ts'
import { createShellTranslator } from '../src/client/i18n.ts'
import {
  ApsisMemoryPage,
  MEMORY_PAGE_TABS,
  type MemoryPageLocale,
  type MemoryPageNavSelection,
  type MemoryPageTab,
  type MockMemoryPageScenario,
} from '../src/client/memory-page/index.ts'
import { createMockMemoryPageAdapter } from '../src/client/memory-page/mock-adapters.ts'
import {
  ApsisLeftRail,
  type NavigationCharacterItem,
} from '../src/client/navigation/index.ts'
import {
  AppearanceProvider,
  APSIS_THEME_CATALOG,
  createAppearanceStore,
  type ApsisThemeId,
} from '../src/client/settings/index.ts'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.tsx'
import {
  DEFAULT_SHELL_METRICS,
  readShellMetrics,
  resolveShellGeometry,
  type ApsisLayoutState,
  type ShellMetrics,
} from '../src/client/shell/layout-store.ts'
import styles from './Batch5Showcase.module.css'

type ShowcaseViewKind = 'agent' | 'user-personas' | 'shared' | 'create'

const SCENARIO_LIST: readonly MockMemoryPageScenario[] = [
  'default',
  'disabled',
  'dreaming',
  'empty',
  'error',
]

const AGENT_ID_LIST = ['default', 'nova', 'atlas'] as const
const VIEW_LIST: readonly ShowcaseViewKind[] = ['agent', 'user-personas', 'shared', 'create']

const VALID_THEMES = new Set<string>(APSIS_THEME_CATALOG.map(item => item.id))
const VALID_SCENARIOS = new Set<string>(SCENARIO_LIST)
const VALID_TABS = new Set<string>(MEMORY_PAGE_TABS)
const VALID_VIEWS = new Set<string>(VIEW_LIST)

const FIXED_NOW_MS = Date.UTC(2026, 11, 2, 14, 0, 0)

function resolveThemeParam(raw: string | null): ApsisThemeId {
  const normalized = (raw ?? 'nord').trim().toLowerCase()
  if (normalized === 'midnight') return 'night'
  if (VALID_THEMES.has(normalized)) return normalized as ApsisThemeId
  return 'nord'
}

function parseInitialParams(): {
  readonly view: ShowcaseViewKind
  readonly agent: string
  readonly tab: MemoryPageTab
  readonly scenario: MockMemoryPageScenario
  readonly theme: ApsisThemeId
  readonly locale: MemoryPageLocale
  readonly showControls: boolean
} {
  if (typeof window === 'undefined') {
    return {
      view: 'agent',
      agent: 'default',
      tab: 'profile',
      scenario: 'default',
      theme: 'nord',
      locale: 'zh',
      showControls: false,
    }
  }
  const params = new URLSearchParams(window.location.search)
  const rawView = (params.get('view') ?? 'agent').trim().toLowerCase()
  const rawAgent = (params.get('agent') ?? 'default').trim()
  const rawTab = (params.get('tab') ?? 'profile').trim().toLowerCase()
  const rawScenario = (params.get('scenario') ?? 'default').trim().toLowerCase()
  const rawLang = (params.get('lang') ?? params.get('locale') ?? 'zh').trim().toLowerCase()
  const isCapture = params.get('capture') === '1'
  const controlsParam = params.get('controls')

  return {
    view: VALID_VIEWS.has(rawView) ? (rawView as ShowcaseViewKind) : 'agent',
    agent: rawAgent || 'default',
    tab: VALID_TABS.has(rawTab) ? (rawTab as MemoryPageTab) : 'profile',
    scenario: VALID_SCENARIOS.has(rawScenario) ? (rawScenario as MockMemoryPageScenario) : 'default',
    theme: resolveThemeParam(params.get('theme')),
    locale: rawLang.startsWith('en') ? 'en' : 'zh',
    showControls: !isCapture && controlsParam !== '0',
  }
}

function buildNavSelection(
  view: ShowcaseViewKind,
  agent: string,
  tab: MemoryPageTab,
): MemoryPageNavSelection {
  if (view === 'user-personas') return { kind: 'user-personas' }
  if (view === 'shared') return { kind: 'shared' }
  if (view === 'create') return { kind: 'create-agent' }
  return { kind: 'agent', agentId: agent, tab }
}

export function Batch5Showcase(): ReactNode {
  const initial = useMemo(() => parseInitialParams(), [])

  const [view, setView] = useState<ShowcaseViewKind>(initial.view)
  const [agent, setAgent] = useState<string>(initial.agent)
  const [tab, setTab] = useState<MemoryPageTab>(initial.tab)
  const [scenario, setScenario] = useState<MockMemoryPageScenario>(initial.scenario)
  const [seedTheme, setSeedTheme] = useState<ApsisThemeId>(initial.theme)
  const [initialLocale, setInitialLocale] = useState<MemoryPageLocale>(initial.locale)
  const [navSeq, setNavSeq] = useState(0)

  const shellRef = useRef<HTMLDivElement>(null)
  const [appWidth, setAppWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1360,
  )
  const [metrics, setMetrics] = useState<ShellMetrics>(DEFAULT_SHELL_METRICS)

  interface ShowcaseBundle {
    readonly appearanceStore: ReturnType<typeof createAppearanceStore>
    readonly windowEnvironmentStore: ReturnType<typeof createWindowEnvironmentStore>
    readonly adapter: ReturnType<typeof createMockMemoryPageAdapter>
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

  // StrictMode-safe: create and dispose all stores & mock adapter inside the same useEffect.
  useEffect(() => {
    const appearanceStore = createAppearanceStore({
      storage: null,
      doc: typeof document !== 'undefined' ? document : null,
      initialThemeId: seedTheme,
    })
    const windowEnvironmentStore = createWindowEnvironmentStore({
      storage: null,
      now: () => FIXED_NOW_MS,
      seed: 42,
    })
    const adapter = createMockMemoryPageAdapter({
      scenario,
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
  }, [scenario, seedTheme, initialLocale])

  const noopSubscribe = useCallback(() => () => {}, [])
  const fallbackAppearanceSnapshot = useMemo(() => ({ themeId: seedTheme }), [seedTheme])
  const fallbackAdapterState = useMemo(
    () => ({ profiles: [] as readonly { readonly agentId: string; readonly displayName: string; readonly avatar?: string; readonly accentColor?: string }[] }),
    [],
  )

  const activeLocale = useSyncExternalStore(
    bundle ? bundle.adapter.locale.subscribe : noopSubscribe,
    bundle ? bundle.adapter.locale.getSnapshot : () => initialLocale,
    bundle ? bundle.adapter.locale.getSnapshot : () => initialLocale,
  )
  const appearanceState = useSyncExternalStore(
    bundle ? bundle.appearanceStore.state.subscribe : noopSubscribe,
    bundle ? bundle.appearanceStore.state.getSnapshot : () => fallbackAppearanceSnapshot,
    bundle ? bundle.appearanceStore.state.getSnapshot : () => fallbackAppearanceSnapshot,
  )
  const adapterState = useSyncExternalStore(
    bundle ? bundle.adapter.state.subscribe : noopSubscribe,
    bundle ? bundle.adapter.state.getSnapshot : () => fallbackAdapterState,
    bundle ? bundle.adapter.state.getSnapshot : () => fallbackAdapterState,
  )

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
        activePanelId: 'apsis-memory',
        registeredPanelIds: ['conversation', 'apsis-memory', 'apsis-settings'],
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

  const railCharacters = useMemo<readonly NavigationCharacterItem[]>(
    () =>
      adapterState.profiles.map((profile, idx) => ({
        agentId: profile.agentId,
        displayName: profile.displayName,
        initial: Array.from(profile.displayName.trim())[0] ?? '?',
        avatar: profile.avatar,
        accentColor: profile.accentColor,
        presence: idx === 0 ? 'awake' : idx === 1 ? 'solo' : 'sleep',
        runningCount: 0,
        sessionCount: 3,
        latestSessionId: `s_${profile.agentId}_1`,
        hasUnread: false,
      })),
    [adapterState.profiles],
  )

  const noop = useCallback(() => {}, [])

  const railContent = useMemo(
    () => (
      <ApsisLeftRail
        activeId="memory"
        characters={railCharacters}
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
    [noop, railCharacters, t],
  )

  const initialSelection = useMemo(
    () => buildNavSelection(view, agent, tab),
    [view, agent, tab],
  )

  if (!bundle) return null

  return (
    <div
      className={styles.stage}
      data-apsis-batch5-showcase="true"
      data-apsis-showcase-view={view}
      data-apsis-showcase-agent={agent}
      data-apsis-showcase-tab={tab}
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
              <ApsisMemoryPage
                key={`${scenario}:${String(navSeq)}`}
                adapter={bundle.adapter}
                initialSelection={initialSelection}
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
            <span className={styles.devLabel}>View</span>
            <select
              className={styles.devSelect}
              value={view}
              onChange={e => {
                setView(e.target.value as ShowcaseViewKind)
                setNavSeq(n => n + 1)
              }}
            >
              {VIEW_LIST.map(v => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.devGroup}>
            <span className={styles.devLabel}>Agent</span>
            <select
              className={styles.devSelect}
              value={agent}
              onChange={e => {
                setAgent(e.target.value)
                setView('agent')
                setNavSeq(n => n + 1)
              }}
            >
              {AGENT_ID_LIST.map(id => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.devGroup}>
            <span className={styles.devLabel}>Tab</span>
            <select
              className={styles.devSelect}
              value={tab}
              onChange={e => {
                setTab(e.target.value as MemoryPageTab)
                setView('agent')
                setNavSeq(n => n + 1)
              }}
            >
              {MEMORY_PAGE_TABS.map(id => (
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
              onChange={e => setScenario(e.target.value as MockMemoryPageScenario)}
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
                bundle.adapter.setLocale?.('zh')
              }}
            >
              中文
            </button>
            <button
              type="button"
              className={`${styles.devBtn} ${activeLocale === 'en' ? styles.devBtnActive : ''}`}
              onClick={() => {
                setInitialLocale('en')
                bundle.adapter.setLocale?.('en')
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
