import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createShellTranslator } from '../src/client/i18n.ts'
import {
  ApsisAttachMenu,
  ApsisMetalContextKeeper,
  ApsisMetalSend,
} from '../src/client/fx/index.ts'
import type {
  ApsisCoreInfraSnapshotLike,
  ApsisMemorySnapshotLike,
  ApsisModePresetViewLike,
  ApsisSessionMemoryMode,
  ResolvedSessionMemoryView,
} from '../src/client/chat/index.ts'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.tsx'
import {
  DEFAULT_SHELL_METRICS,
  readShellMetrics,
  resolveShellGeometry,
  type ApsisLayoutState,
  type ShellMetrics,
  type ShellPosture,
} from '../src/client/shell/layout-store.ts'
import {
  ApsisLeftRail,
  ApsisSessionDrawer,
  type LeftRailActiveId,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from '../src/client/navigation/index.ts'
import {
  ApsisRainGlassCanvas,
  ApsisWindowEnvironmentPopover,
  ApsisWindowSillHome,
  createWindowEnvironmentStore,
  useWindowEnvironment,
  type BackdropPresetId,
  type BackdropSourceKind,
  type ForegroundDensity,
  type QualityPreference,
  type RainControllerStatus,
  type RainPerfSnapshot,
  type RealWeatherFeedSnapshot,
  type WindowSillMode,
  type WindowTimeMode,
  type WindowWeatherMode,
} from '../src/client/home/index.ts'
import {
  ApsisModelEffortPicker,
  ApsisPermissionShield,
  type PrismModelProviderGroupLike,
} from '../src/client/prism/index.ts'
import styles from './Batch3Showcase.module.css'

export type Batch3ThemeId =
  | 'nord'
  | 'neutral-gray'
  | 'graphite'
  | 'warm-charcoal'
  | 'slate-teal'
  | 'mist-violet'
  | 'night'
  | 'blue-hour'
  | 'misty-rain'
  | 'ink-teal'

export const BATCH3_THEMES: readonly Batch3ThemeId[] = [
  'nord',
  'warm-charcoal',
  'misty-rain',
  'graphite',
  'slate-teal',
  'mist-violet',
  'night',
  'blue-hour',
  'ink-teal',
  'neutral-gray',
]

export type Batch3StateId =
  | 'b3-night-rain-city'
  | 'b3-day-rain-city'
  | 'b3-night-rain-harbor'
  | 'b3-night-clear-city'
  | 'b3-rain-off-city'
  | 'b3-rain-off-procedural'
  | 'b3-empty-away'
  | 'b3-custom-mode'
  | 'b3-presence-popover'
  | 'b3-away-detail'
  | 'b3-env-popover'
  | 'b3-theme-warm-charcoal'
  | 'b3-theme-misty-rain'
  | 'b3-airy-density'
  | 'b3-reduced-motion'
  | 'b3-focus-unmount'

export interface Batch3ShowcaseProps {
  readonly initialState?: Batch3StateId
  readonly initialTheme?: Batch3ThemeId
  readonly initialShowHud?: boolean
  readonly onSwitchToBatch1?: () => void
  readonly onSwitchToBatch2?: () => void
}

interface Batch3Preset {
  readonly id: Batch3StateId
  readonly label: string
  readonly posture: ShellPosture
  readonly theme: Batch3ThemeId
  readonly timeMode: WindowTimeMode
  readonly weatherMode: WindowWeatherMode
  readonly rainEnabled: boolean
  readonly backdropSource: BackdropSourceKind
  readonly backdropPresetId: BackdropPresetId
  readonly qualityTier: QualityPreference
  readonly foregroundDensity: ForegroundDensity
  readonly hideAwayWhenEmpty: boolean
  readonly emptyAway: boolean
  readonly modeKind: WindowSillMode
  readonly activePresetId: string | null
  readonly reducedMotion?: boolean
  readonly realWeatherFeed?: RealWeatherFeedSnapshot | null
}

const FIXED_NOW_MS = new Date(2026, 11, 1, 21, 30, 0).getTime()
const MIN_MS = 60 * 1000
const HOUR_MS = 60 * MIN_MS

const BATCH3_PRESETS: readonly Batch3Preset[] = [
  {
    id: 'b3-night-rain-city',
    label: '雨夜城市',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-day-rain-city',
    label: '阴雨日景',
    posture: 'home',
    theme: 'nord',
    timeMode: 'day',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-night-rain-harbor',
    label: '雨夜城市（备选）',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-night-clear-city',
    label: '晴夜窗景',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'clear',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-rain-off-city',
    label: '无雨实景',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: false,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-rain-off-procedural',
    label: '无雨程序远景',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: false,
    backdropSource: 'procedural',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-empty-away',
    label: '空动态隐藏',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: true,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-custom-mode',
    label: '自定义模式',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'custom',
    activePresetId: 'preset-deep-reading',
  },
  {
    id: 'b3-presence-popover',
    label: '多会话气泡',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-away-detail',
    label: '动态详情',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-env-popover',
    label: '环境与画质',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'shuffle',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
    realWeatherFeed: null,
  },
  {
    id: 'b3-theme-warm-charcoal',
    label: '暖炭主题',
    posture: 'home',
    theme: 'warm-charcoal',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-theme-misty-rain',
    label: '烟雨主题',
    posture: 'home',
    theme: 'misty-rain',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-airy-density',
    label: '疏朗密度',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'airy',
    hideAwayWhenEmpty: true,
    emptyAway: true,
    modeKind: 'chat',
    activePresetId: null,
  },
  {
    id: 'b3-reduced-motion',
    label: '静止帧降级',
    posture: 'home',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'static',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
    reducedMotion: true,
  },
  {
    id: 'b3-focus-unmount',
    label: '焦点卸载',
    posture: 'focus',
    theme: 'nord',
    timeMode: 'night',
    weatherMode: 'rain',
    rainEnabled: true,
    backdropSource: 'image',
    backdropPresetId: 'city',
    qualityTier: 'auto',
    foregroundDensity: 'standard',
    hideAwayWhenEmpty: true,
    emptyAway: false,
    modeKind: 'chat',
    activePresetId: null,
  },
]

const PRESET_MAP = new Map<Batch3StateId, Batch3Preset>(
  BATCH3_PRESETS.map(p => [p.id, p]),
)

const SAMPLE_SESSIONS: readonly NavigationSessionItem[] = [
  {
    id: 's_b3_1',
    title: '雨窗光学折射与 10 主题配色校核',
    agentId: 'assistant-a',
    modeKind: 'chat',
    workspaceId: 'ws_apsis',
    workspaceTitle: 'Apsis',
    updatedAt: FIXED_NOW_MS - 4 * MIN_MS,
    running: true,
    pinned: true,
  },
  {
    id: 's_b3_2',
    title: '首屏零位移控制条与自定义预设',
    agentId: 'assistant-a',
    modeKind: 'task',
    workspaceId: 'ws_apsis',
    workspaceTitle: 'Apsis',
    updatedAt: FIXED_NOW_MS - 32 * MIN_MS,
    running: false,
  },
  {
    id: 's_b3_3',
    title: '晚间记忆整理与长期偏好归纳',
    agentId: 'assistant-a',
    modeKind: 'chat',
    updatedAt: FIXED_NOW_MS - 3 * HOUR_MS,
    running: false,
  },
  {
    id: 's_b3_4',
    title: 'WebGL2 帧预算自动降档基准脚本',
    agentId: 'assistant-b',
    modeKind: 'task',
    workspaceId: 'ws_apsis',
    workspaceTitle: 'Apsis',
    updatedAt: FIXED_NOW_MS - 48 * MIN_MS,
    running: false,
  },
  {
    id: 's_b3_5',
    title: '离线字体切片与路由安全单测',
    agentId: 'assistant-b',
    modeKind: 'task',
    workspaceId: 'ws_apsis',
    workspaceTitle: 'Apsis',
    updatedAt: FIXED_NOW_MS - 5 * HOUR_MS,
    running: false,
  },
  {
    id: 's_b3_6',
    title: '技术文档结构与索引归档',
    agentId: 'assistant-c',
    modeKind: 'chat',
    updatedAt: FIXED_NOW_MS - 2 * HOUR_MS,
    running: false,
  },
]

const SAMPLE_CHARACTERS: readonly NavigationCharacterItem[] = [
  {
    agentId: 'assistant-a',
    displayName: '星回助手',
    accentColor: 'var(--apsis-warm)',
    presence: 'busy',
    activeSessionCount: 3,
    runningSessionCount: 1,
    latestSessionId: 's_b3_1',
    sessions: SAMPLE_SESSIONS.filter(s => s.agentId === 'assistant-a'),
  },
  {
    agentId: 'assistant-b',
    displayName: '架构助手',
    accentColor: 'var(--apsis-link)',
    presence: 'awake',
    activeSessionCount: 2,
    runningSessionCount: 0,
    latestSessionId: 's_b3_4',
    sessions: SAMPLE_SESSIONS.filter(s => s.agentId === 'assistant-b'),
  },
  {
    agentId: 'assistant-c',
    displayName: '资料整理',
    accentColor: 'var(--apsis-success)',
    presence: 'solo',
    activeSessionCount: 1,
    runningSessionCount: 0,
    latestSessionId: 's_b3_6',
    sessions: SAMPLE_SESSIONS.filter(s => s.agentId === 'assistant-c'),
  },
  {
    agentId: 'assistant-d',
    displayName: '创意伙伴',
    accentColor: 'var(--apsis-text-muted)',
    presence: 'sleep',
    activeSessionCount: 0,
    runningSessionCount: 0,
    sessions: [],
  },
]

const SAMPLE_CUSTOM_PRESETS: readonly ApsisModePresetViewLike[] = [
  {
    presetId: 'preset-deep-reading',
    name: '深度研读',
    description: '聚焦长文拆解与引用溯源，不自动修改本地文件',
    modeKind: 'custom',
    broken: false,
  },
  {
    presetId: 'preset-copy-polish',
    name: '极简校对',
    description: '只保留最小文字润色与结构核对',
    modeKind: 'custom',
    broken: false,
  },
  {
    presetId: 'preset-broken-ignored',
    name: '损坏预设（应被过滤）',
    modeKind: 'custom',
    broken: true,
  },
]

const SAMPLE_MEMORY_SNAPSHOT: ApsisMemorySnapshotLike = {
  agents: {
    'assistant-a': {
      agentId: 'assistant-a',
      soloAwaySummary: '整理了今晚雨窗折射的 3 组对照参数，并标出了日间过曝上限建议值。',
      dreaming: {
        state: 'idle',
        lastCompletedAt: FIXED_NOW_MS - 2 * HOUR_MS,
        processedSessions: 4,
      },
      pendingGrowthProposals: [
        {
          id: 'prop-1',
          title: '保留高对比度文字呼吸区',
          summary: '在雨量较大时优先维持问候语区域稀疏度，避免大水滴反复遮挡标题。',
        },
        {
          id: 'prop-2',
          title: '阴雨日景默认压暗上限 0.62',
          summary: '保证暖白文字在白天雨窗下仍保持舒适对比度。',
        },
      ],
    },
    'assistant-c': {
      agentId: 'assistant-c',
      soloAwaySummary: '归档了离线字体切片清单与 WebP 远景素材校验记录。',
    },
  },
}

const SAMPLE_CORE_INFRA_SNAPSHOT: ApsisCoreInfraSnapshotLike = {
  scheduler: {
    recentFinishedTasks: [
      {
        id: 'task-bench-1',
        label: '雨窗 WebGL2 帧预算基准巡检',
        kind: 'scheduled',
        status: 'completed',
        scopeKey: 'agent:assistant-b:session:s_b3_4',
        finishedAt: FIXED_NOW_MS - 11 * MIN_MS,
      },
    ],
  },
}

const SAMPLE_MODEL_GROUPS: readonly PrismModelProviderGroupLike[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    models: [
      {
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        reasoning: {
          defaultEffort: 'high',
          efforts: [
            { id: 'low', name: '低' },
            { id: 'medium', name: '中' },
            { id: 'high', name: '高' },
            { id: 'max', name: '极高' },
          ],
        },
      },
      {
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
      },
    ],
  },
]

interface Batch3Controls {
  setState(id: Batch3StateId): void
  setPosture(posture: ShellPosture): void
  setTheme(theme: Batch3ThemeId): void
  setModeKind(mode: WindowSillMode): void
  setEmptyAway(empty: boolean): void
  setTimeMode(mode: WindowTimeMode): void
  setWeatherMode(mode: WindowWeatherMode): void
  setRainEnabled(enabled: boolean): void
  setBackdropSource(source: BackdropSourceKind): void
  setBackdropPresetId(preset: BackdropPresetId): void
  setQualityTier(tier: QualityPreference): void
  setForegroundDensity(density: ForegroundDensity): void
  setHideAwayWhenEmpty(hide: boolean): void
  setReducedMotion(reduced: boolean): void
  setRealWeatherFeed(feed: RealWeatherFeedSnapshot | null): void
  getSnapshot(): {
    readonly stateId: Batch3StateId
    readonly posture: ShellPosture
    readonly theme: Batch3ThemeId
    readonly modeKind: WindowSillMode
    readonly activePresetId: string | null
    readonly memoryMode: ApsisSessionMemoryMode
    readonly emptyAway: boolean
    readonly reducedMotion: boolean
    readonly env: ReturnType<typeof useWindowEnvironment>
    readonly rainStatus: RainControllerStatus | null
    readonly rainPerf: RainPerfSnapshot | null
  }
}

declare global {
  interface Window {
    __batch3Controls?: Batch3Controls
  }
}

export function Batch3Showcase({
  initialState = 'b3-night-rain-city',
  initialTheme,
  initialShowHud = true,
  onSwitchToBatch1,
  onSwitchToBatch2,
}: Batch3ShowcaseProps): ReactNode {
  const initPreset = PRESET_MAP.get(initialState) ?? BATCH3_PRESETS[0]!
  const envStore = useMemo(
    () =>
      createWindowEnvironmentStore({
        storage: null,
        seed: 20261201,
        now: () => FIXED_NOW_MS,
      }),
    [],
  )

  useEffect(() => {
    return () => {
      envStore.dispose()
    }
  }, [envStore])

  const envState = useWindowEnvironment(envStore)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const modelTriggerRef = useRef<HTMLDivElement | null>(null)

  const [stateId, setStateId] = useState<Batch3StateId>(initPreset.id)
  const [posture, setPosture] = useState<ShellPosture>(initPreset.posture)
  const [theme, setTheme] = useState<Batch3ThemeId>(initialTheme ?? initPreset.theme)
  const [showHud, setShowHud] = useState<boolean>(initialShowHud)
  const [reducedMotion, setReducedMotion] = useState<boolean>(Boolean(initPreset.reducedMotion))
  const [appWidth, setAppWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1360,
  )
  const [metrics, setMetrics] = useState<ShellMetrics>(DEFAULT_SHELL_METRICS)

  const [activeAgentId, setActiveAgentId] = useState<string>('assistant-a')
  const [activeSessionId, setActiveSessionId] = useState<string>('s_b3_1')
  const [modeKind, setModeKind] = useState<WindowSillMode>(initPreset.modeKind)
  const [activePresetId, setActivePresetId] = useState<string | null>(initPreset.activePresetId)
  const [memoryMode, setMemoryMode] = useState<ApsisSessionMemoryMode>('write')
  const [emptyAway, setEmptyAway] = useState<boolean>(initPreset.emptyAway)
  const [draft, setDraft] = useState<string>('')
  const [permissionPreset, setPermissionPreset] = useState<string>('workspace-write')
  const [selectedModel, setSelectedModel] = useState<{
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }>({
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })
  const [drawerPinned, setDrawerPinned] = useState<boolean>(false)
  const [floatingDrawerOpen, setFloatingDrawerOpen] = useState<boolean>(false)
  const [rainStatus, setRainStatus] = useState<RainControllerStatus | null>(null)
  const [rainPerf, setRainPerf] = useState<RainPerfSnapshot | null>(null)

  const t = useMemo(() => createShellTranslator('zh'), [])

  const applyPreset = useCallback(
    (id: Batch3StateId, overrideTheme?: Batch3ThemeId) => {
      const preset = PRESET_MAP.get(id)
      if (!preset) return
      setStateId(preset.id)
      setPosture(preset.posture)
      setTheme(overrideTheme ?? preset.theme)
      setModeKind(preset.modeKind)
      setActivePresetId(preset.activePresetId)
      setEmptyAway(preset.emptyAway)
      setReducedMotion(Boolean(preset.reducedMotion))
      envStore.updateSettings({
        timeMode: preset.timeMode,
        weatherMode: preset.weatherMode,
        rainEnabled: preset.rainEnabled,
        backdropSource: preset.backdropSource,
        backdropPresetId: preset.backdropPresetId,
        qualityTier: preset.qualityTier,
        foregroundDensity: preset.foregroundDensity,
        hideAwayWhenEmpty: preset.hideAwayWhenEmpty,
      })
      if (preset.realWeatherFeed !== undefined) {
        envStore.setRealWeatherFeed(preset.realWeatherFeed, FIXED_NOW_MS)
      }
    },
    [envStore],
  )

  // Apply initial preset into isolated environment store on first mount
  useEffect(() => {
    applyPreset(initPreset.id, initialTheme)
  }, [applyPreset, initPreset.id, initialTheme])

  useEffect(() => {
    document.documentElement.setAttribute('data-apsis-theme', theme)
  }, [theme])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const sync = (): void => {
      setAppWidth(Math.round(el.getBoundingClientRect().width || window.innerWidth))
      setMetrics(readShellMetrics(el))
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'INPUT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (event.key.toLowerCase() === 'h') {
        setShowHud(prev => !prev)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const layoutState: ApsisLayoutState = useMemo(
    () => ({
      panelInfo: { activePanelId: null },
      appWidth,
      sidebarCollapsed: false,
      drawerOpen: false,
      rightbarShown: false,
      rightbarFullscreen: false,
      rightbarWidth: null,
      pendingCollapseRightbar: false,
      posture,
      drawerPinned,
      floatingDrawerOpen,
      rightbarCardMode: 'docked-wing',
      spatialRailEnabled: true,
    }),
    [appWidth, posture, drawerPinned, floatingDrawerOpen],
  )

  const geometry = useMemo(
    () => resolveShellGeometry(layoutState, metrics),
    [layoutState, metrics],
  )

  useEffect(() => {
    window.__batch3Controls = {
      setState: id => applyPreset(id),
      setPosture,
      setTheme,
      setModeKind,
      setEmptyAway,
      setTimeMode: m => envStore.setTimeMode(m),
      setWeatherMode: m => envStore.setWeatherMode(m),
      setRainEnabled: v => envStore.setRainEnabled(v),
      setBackdropSource: s => envStore.setBackdropSource(s),
      setBackdropPresetId: p => envStore.setBackdropPresetId(p),
      setQualityTier: q => envStore.setQualityTier(q),
      setForegroundDensity: d => envStore.setForegroundDensity(d),
      setHideAwayWhenEmpty: h => envStore.setHideAwayWhenEmpty(h),
      setReducedMotion,
      setRealWeatherFeed: f => envStore.setRealWeatherFeed(f, FIXED_NOW_MS),
      getSnapshot: () => ({
        stateId,
        posture,
        theme,
        modeKind,
        activePresetId,
        memoryMode,
        emptyAway,
        reducedMotion,
        env: envStore.getState(),
        rainStatus,
        rainPerf,
      }),
    }
    return () => {
      delete window.__batch3Controls
    }
  }, [
    applyPreset,
    envStore,
    stateId,
    posture,
    theme,
    modeKind,
    activePresetId,
    memoryMode,
    emptyAway,
    reducedMotion,
    rainStatus,
    rainPerf,
  ])

  const memoryView: ResolvedSessionMemoryView = useMemo(
    () => ({
      availability: 'ready',
      mode: memoryMode,
      locked: false,
      isForkReadonly: false,
      isPendingDelete: false,
      agentId: activeAgentId,
    }),
    [memoryMode, activeAgentId],
  )

  const activeRailId: LeftRailActiveId =
    posture === 'home'
      ? 'home'
      : posture === 'atlas'
        ? 'atlas'
        : (`character:${activeAgentId}` as LeftRailActiveId)

  const greetingNow = useMemo(
    () =>
      envState.resolvedTime === 'day'
        ? new Date(2026, 11, 1, 10, 15, 0)
        : new Date(2026, 11, 1, 21, 30, 0),
    [envState.resolvedTime],
  )

  const composerSlot = (
    <div className={styles.composerFrame}>
      <div className={styles.warmPool} aria-hidden="true" />
      <div className={styles.composerCard} data-composer-card="">
        <textarea
          className={styles.composerInput}
          rows={2}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder={t('chat.composer.placeholder')}
          aria-label={t('chat.composer.placeholder')}
        />
        <div className={styles.composerBar}>
          <div className={styles.composerLeft}>
            <ApsisAttachMenu
              items={[
                { id: 'file', label: t('chat.composer.attach.uploadFile'), onSelect: () => {} },
                { id: 'image', label: t('chat.composer.attach.uploadImage'), onSelect: () => {} },
                { id: 'cmd', label: t('chat.composer.attach.command'), onSelect: () => {} },
              ]}
              triggerLabel={t('chat.composer.attach.trigger')}
            />
            <ApsisPermissionShield
              modeKind={modeKind === 'custom' ? 'chat' : modeKind}
              currentValue={permissionPreset}
              onSelectPreset={preset => setPermissionPreset(preset)}
              t={t}
            />
          </div>
          <div className={styles.composerRight}>
            <div ref={modelTriggerRef}>
              <ApsisModelEffortPicker
                groups={SAMPLE_MODEL_GROUPS}
                current={selectedModel}
                onSelect={sel => setSelectedModel(sel)}
                t={t}
              />
            </div>
            <ApsisMetalSend
              canSend={draft.trim().length > 0}
              running={false}
              mode="send"
              reflectTargetRef={modelTriggerRef}
              onSend={() => setPosture('focus')}
              sendLabel={t('chat.composer.send')}
              stopLabel={t('chat.composer.stop')}
              retryLabel={t('chat.composer.retryFailed')}
            />
          </div>
        </div>
      </div>
    </div>
  )

  const railContent = (
    <ApsisLeftRail
      activeId={activeRailId}
      characters={SAMPLE_CHARACTERS}
      drawerOpen={drawerPinned || floatingDrawerOpen}
      onSelectHome={() => {
        setPosture('home')
        setFloatingDrawerOpen(false)
      }}
      onSelectAtlas={() => {
        setPosture('atlas')
        setFloatingDrawerOpen(false)
      }}
      onSelectCharacter={agentId => {
        setActiveAgentId(agentId)
        setPosture('focus')
        if (!drawerPinned) setFloatingDrawerOpen(false)
      }}
      onRequestOpenDrawer={agentId => {
        setActiveAgentId(agentId)
        if (!drawerPinned) setFloatingDrawerOpen(true)
      }}
      t={t}
    />
  )

  const sessionDrawerContent = (
    <ApsisSessionDrawer
      sessions={SAMPLE_SESSIONS}
      activeSessionId={activeSessionId}
      activeCharacterId={activeAgentId}
      activeCharacterName={
        SAMPLE_CHARACTERS.find(c => c.agentId === activeAgentId)?.displayName ?? '星回助手'
      }
      pinned={drawerPinned}
      onTogglePin={next => {
        setDrawerPinned(next)
        if (next) setFloatingDrawerOpen(false)
      }}
      onNewSession={() => {
        setPosture('home')
        setFloatingDrawerOpen(false)
      }}
      onSelectSession={sid => {
        setActiveSessionId(sid)
        setPosture('focus')
        if (!drawerPinned) setFloatingDrawerOpen(false)
      }}
      onRenameSession={() => {}}
      previewDeleteSession={async sid => ({
        sessionId: sid,
        sessionTitle: '演示会话',
        memoryWriteCount: 1,
        willCascadeDeleteMemory: false,
      })}
      onConfirmDeleteSession={() => {}}
      t={t}
    />
  )

  const mainContent =
    posture === 'atlas' ? (
      <div className={styles.focusStage}>
        <div className={styles.focusCard}>
          <button
            type="button"
            className={styles.focusBackBtn}
            onClick={() => setPosture('home')}
          >
            {t('atlas.window.maximizeFocus')}
          </button>
        </div>
      </div>
    ) : posture === 'focus' ? (
      <div className={styles.focusStage} data-apsis-batch3-focus="true">
        <div className={styles.focusCard}>
          <div className={styles.focusHeader}>
            <h2 className={styles.focusTitle}>焦点对话姿态 · §5 单一视觉主角校验</h2>
            <button
              type="button"
              className={styles.focusBackBtn}
              onClick={() => setPosture('home')}
            >
              返回雨窗首屏
            </button>
          </div>
          <div className={styles.focusProse}>
            离开首页进入焦点对话后，雨窗 WebGL2 画布与环境浮窗已彻底卸载（零常驻 GPU/rAF 占用），确保阅读与流式动效互不竞争。
          </div>
        </div>
      </div>
    ) : (
      <div className={styles.homeWrap}>
        <ApsisWindowSillHome
          characters={SAMPLE_CHARACTERS}
          activeAgentId={activeAgentId}
          modeKind={modeKind}
          activePresetId={activePresetId}
          customPresets={SAMPLE_CUSTOM_PRESETS}
          workspaceLabel="Apsis"
          memory={memoryView}
          onSelectMemoryMode={m => setMemoryMode(m)}
          memorySnapshot={emptyAway ? null : SAMPLE_MEMORY_SNAPSHOT}
          coreInfraSnapshot={emptyAway ? null : SAMPLE_CORE_INFRA_SNAPSHOT}
          awayItems={emptyAway ? [] : undefined}
          environmentStore={envStore}
          now={greetingNow}
          onSelectAgent={aid => setActiveAgentId(aid)}
          onOpenSession={sid => {
            setActiveSessionId(sid)
            setPosture('focus')
          }}
          onSelectMode={m => {
            setModeKind(m)
            if (m !== 'custom') setActivePresetId(null)
          }}
          onSelectCustomPreset={pid => {
            setModeKind('custom')
            setActivePresetId(pid)
          }}
          onOpenWorkspacePicker={() => {}}
          composerSlot={composerSlot}
          t={t}
        />
      </div>
    )

  return (
    <div ref={stageRef} className={styles.stage} data-apsis-theme={theme}>
      <ApsisMetalContextKeeper />
      <ApsisShellView
        geometry={geometry}
        metrics={metrics}
        theme={theme}
        posture={posture}
        drawerOpen={false}
        dragging={false}
        animateLayout={false}
        railContent={railContent}
        sessionDrawerContent={sessionDrawerContent}
        drawerPinned={drawerPinned}
        floatingDrawerOpen={floatingDrawerOpen}
        onCloseFloatingDrawer={() => setFloatingDrawerOpen(false)}
        homeBackgroundSlot={
          <ApsisRainGlassCanvas
            environmentStore={envStore}
            qualityTier={reducedMotion ? 'static' : undefined}
            seed={20261201}
            onStatusChange={setRainStatus}
            onPerfSample={setRainPerf}
          />
        }
        homeOverlaySlot={<ApsisWindowEnvironmentPopover environmentStore={envStore} t={t} />}
        mainContent={mainContent}
        t={t}
      />

      {showHud && (
        <div className={styles.hud} role="toolbar" aria-label="Batch 3 Rain Window Showcase Controls">
          {BATCH3_PRESETS.slice(0, 10).map(preset => (
            <button
              key={preset.id}
              type="button"
              className={`${styles.hudBtn} ${stateId === preset.id ? styles.hudBtnActive : ''}`}
              onClick={() => applyPreset(preset.id)}
            >
              {preset.label}
            </button>
          ))}
          <span className={styles.hudSep} />
          <button
            type="button"
            className={styles.hudBtn}
            onClick={() => {
              const idx = BATCH3_THEMES.indexOf(theme)
              const next = BATCH3_THEMES[(idx + 1) % BATCH3_THEMES.length]!
              setTheme(next)
            }}
          >
            主题 · {theme}
          </button>
          <button
            type="button"
            className={`${styles.hudBtn} ${reducedMotion ? styles.hudBtnActive : ''}`}
            onClick={() => setReducedMotion(prev => !prev)}
          >
            静止帧
          </button>
          {onSwitchToBatch2 && (
            <>
              <span className={styles.hudSep} />
              <button type="button" className={styles.hudBtn} onClick={onSwitchToBatch2}>
                Batch 2
              </button>
            </>
          )}
          {onSwitchToBatch1 && (
            <button type="button" className={styles.hudBtn} onClick={onSwitchToBatch1}>
              Batch 1
            </button>
          )}
        </div>
      )}
    </div>
  )
}
