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
  ApsisLoungePage,
  createLoungeRightbarBridge,
  type LoungeLocale,
  type LoungeMember,
  type LoungeMockScenario,
} from '../src/client/lounge/index.ts'
import {
  createMockLoungeAdapter,
  LOUNGE_MOCK_FIXED_NOW_MS,
} from '../src/client/lounge/mock-adapters.ts'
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
import styles from './Batch6Showcase.module.css'

export type Batch6ShowcaseScenario = LoungeMockScenario | 'hide-identity-modal'

const SCENARIO_LIST: readonly Batch6ShowcaseScenario[] = [
  'active-chat',
  'relay-streaming',
  'mention-picker',
  'room-drawer',
  'create-room',
  'hide-identity-modal',
  'empty',
  'unavailable',
]

const VALID_THEMES = new Set<string>(APSIS_THEME_CATALOG.map(item => item.id))
const VALID_SCENARIOS = new Set<string>(SCENARIO_LIST)

function resolveThemeParam(raw: string | null): ApsisThemeId {
  const normalized = (raw ?? 'nord').trim().toLowerCase()
  if (normalized === 'midnight') return 'night'
  if (VALID_THEMES.has(normalized)) return normalized as ApsisThemeId
  return 'nord'
}

function toMockScenario(scenario: Batch6ShowcaseScenario): LoungeMockScenario {
  if (scenario === 'hide-identity-modal') return 'room-drawer'
  return scenario
}

function parseInitialParams(): {
  readonly scenario: Batch6ShowcaseScenario
  readonly theme: ApsisThemeId
  readonly locale: LoungeLocale
  readonly showControls: boolean
} {
  if (typeof window === 'undefined') {
    return {
      scenario: 'active-chat',
      theme: 'nord',
      locale: 'zh',
      showControls: false,
    }
  }
  const params = new URLSearchParams(window.location.search)
  const rawScenario = (params.get('scenario') ?? 'active-chat').trim().toLowerCase()
  const rawLang = (params.get('lang') ?? params.get('locale') ?? 'zh').trim().toLowerCase()
  const isCapture = params.get('capture') === '1'
  const controlsParam = params.get('controls')

  return {
    scenario: VALID_SCENARIOS.has(rawScenario)
      ? (rawScenario as Batch6ShowcaseScenario)
      : 'active-chat',
    theme: resolveThemeParam(params.get('theme')),
    locale: rawLang.startsWith('en') ? 'en' : 'zh',
    showControls: !isCapture && controlsParam !== '0',
  }
}

export function Batch6Showcase(): ReactNode {
  const initial = useMemo(() => parseInitialParams(), [])

  const [scenario, setScenario] = useState<Batch6ShowcaseScenario>(initial.scenario)
  const [seedTheme, setSeedTheme] = useState<ApsisThemeId>(initial.theme)
  const [initialLocale, setInitialLocale] = useState<LoungeLocale>(initial.locale)
  const [mountSeq, setMountSeq] = useState(0)

  const shellRef = useRef<HTMLDivElement>(null)
  const [appWidth, setAppWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1360,
  )
  const [metrics, setMetrics] = useState<ShellMetrics>(DEFAULT_SHELL_METRICS)

  interface ShowcaseBundle {
    readonly appearanceStore: ReturnType<typeof createAppearanceStore>
    readonly windowEnvironmentStore: ReturnType<typeof createWindowEnvironmentStore>
    readonly adapter: ReturnType<typeof createMockLoungeAdapter>
    readonly rightbarBridge: ReturnType<typeof createLoungeRightbarBridge>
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
      now: () => LOUNGE_MOCK_FIXED_NOW_MS,
      seed: 42,
    })
    const adapter = createMockLoungeAdapter({
      scenario: toMockScenario(scenario),
      initialLocale,
      nowMs: LOUNGE_MOCK_FIXED_NOW_MS,
    })
    const rightbarBridge = createLoungeRightbarBridge()
    const nextBundle: ShowcaseBundle = {
      appearanceStore,
      windowEnvironmentStore,
      adapter,
      rightbarBridge,
    }
    setBundle(nextBundle)
    return () => {
      rightbarBridge.reset()
      adapter.dispose()
      windowEnvironmentStore.dispose()
      appearanceStore.dispose()
    }
  }, [scenario, seedTheme, initialLocale])

  const noopSubscribe = useCallback(() => () => {}, [])
  const fallbackAppearanceSnapshot = useMemo(() => ({ themeId: seedTheme }), [seedTheme])
  const fallbackAdapterState = useMemo(
    () => ({
      availableProfiles: [] as readonly LoungeMember[],
    }),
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

  const fallbackRightbarState = useMemo(() => ({ open: false, portalHost: null }), [])
  const rightbarState = useSyncExternalStore(
    bundle ? bundle.rightbarBridge.state.subscribe : noopSubscribe,
    bundle ? bundle.rightbarBridge.state.getSnapshot : () => fallbackRightbarState,
    bundle ? bundle.rightbarBridge.state.getSnapshot : () => fallbackRightbarState,
  )

  const t = useMemo(() => createShellTranslator(activeLocale), [activeLocale])

  const layoutState: ApsisLayoutState = useMemo(
    () => ({
      appWidth,
      sidebarCollapsed: true,
      drawerOpen: false,
      rightbarShown: rightbarState.open,
      rightbarFullscreen: false,
      rightbarWidth: 324,
      pendingCollapseRightbar: false,
      panelInfo: {
        activePanelId: 'apsis-lounge',
      },
      posture: 'page',
      spatialRailEnabled: true,
      drawerPinned: false,
      drawerPinnedRestoreOnToggle: false,
      floatingDrawerOpen: false,
      drawerSearchFocusSeq: 0,
      rightbarCardMode: 'docked-wing',
    }),
    [appWidth, rightbarState.open],
  )

  const geometry = useMemo(
    () => resolveShellGeometry(layoutState, metrics),
    [layoutState, metrics],
  )

  const railCharacters = useMemo<readonly NavigationCharacterItem[]>(
    () =>
      adapterState.availableProfiles.map((profile, idx) => ({
        agentId: profile.agentId,
        displayName: profile.displayName,
        initial: Array.from(profile.displayName.trim())[0] ?? '?',
        avatar: profile.avatar,
        accentColor: profile.accentColor,
        presence:
          scenario === 'relay-streaming' && profile.agentId === 'researcher'
            ? 'busy'
            : idx === 0
              ? 'awake'
              : idx === 1
                ? 'solo'
                : 'sleep',
        runningCount: scenario === 'relay-streaming' && profile.agentId === 'researcher' ? 1 : 0,
        sessionCount: 2,
        latestSessionId: `s_${profile.agentId}_1`,
        hasUnread: false,
      })),
    [adapterState.availableProfiles, scenario],
  )

  const noop = useCallback(() => {}, [])

  const railContent = useMemo(
    () => (
      <ApsisLeftRail
        activeId="lounge"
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

  if (!bundle) return null

  return (
    <div
      className={styles.stage}
      data-apsis-batch6-showcase="true"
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
              <ApsisLoungePage
                key={`${scenario}:${initialLocale}:${String(mountSeq)}`}
                adapter={bundle.adapter}
                rightbarBridge={bundle.rightbarBridge}
                initialDrawerOpen={scenario === 'room-drawer' || scenario === 'hide-identity-modal'}
                initialCreateMode={scenario === 'create-room'}
                initialMentionOpen={scenario === 'mention-picker'}
                initialHideIdentityModalOpen={scenario === 'hide-identity-modal'}
                t={t}
              />
            }
            rightbarContent={
              <div
                ref={el => bundle.rightbarBridge.setPortalHost(el)}
                style={{ width: '100%', height: '100%' }}
              />
            }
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
            <span className={styles.devLabel}>Scenario</span>
            <select
              className={styles.devSelect}
              value={scenario}
              onChange={e => {
                setScenario(e.target.value as Batch6ShowcaseScenario)
                setMountSeq(n => n + 1)
              }}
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
                setMountSeq(n => n + 1)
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
                setMountSeq(n => n + 1)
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
