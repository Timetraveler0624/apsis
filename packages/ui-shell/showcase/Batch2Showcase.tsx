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
  ApsisBorderBeam,
  ApsisMetalContextKeeper,
  ApsisMetalSend,
  ApsisThinkingOrb,
} from '../src/client/fx/index.ts'
import {
  ApsisHeaderMemoryControl,
  ApsisHeaderStatusUtilities,
  ApsisTurnProcessView,
  type ApsisSessionMemoryMode,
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
  ApsisWindowSillHome,
  type WindowSillMode,
} from '../src/client/home/index.ts'
import {
  ApsisBtwBranchBadge,
  aggregateActiveSkills,
  aggregateContextMedia,
  aggregateRecalledMemories,
  normalizeChangedFiles,
  normalizeSavedMemoryItems,
  resolveHandoffAnchor,
  type WingArtifactItem,
  type WingSessionEventLike,
} from '../src/client/wing/index.ts'
import { SessionMemory } from '../src/client/wing/SessionMemory.tsx'
import { ArtifactRows, FileRows, MediaRows, SkillRows } from '../src/client/wing/SessionPanelRows.tsx'
import {
  ApsisAmbientAura,
  ApsisContextVial,
  ApsisEdgeOutline,
  ApsisModelEffortPicker,
  ApsisPermissionShield,
  ApsisRegenerateAction,
  attachLongCodeFoldManager,
  type AmbientAuraState,
  type EdgeOutlineTurnItem,
  type PrismModelProviderGroupLike,
} from '../src/client/prism/index.ts'
import styles from './Batch2Showcase.module.css'

export type Batch2StateId =
  | 'b2-home'
  | 'b2-chat'
  | 'b2-task'
  | 'b2-drawer'
  | 'b2-prism-popovers'
  | 'b2-streaming'
  | 'b2-states'
  | 'b2-atlas'

export interface Batch2ShowcaseProps {
  readonly initialState?: Batch2StateId
  readonly initialTheme?: 'nord' | 'graphite'
  readonly initialShowHud?: boolean
  readonly onSwitchToBatch1?: () => void
  readonly onSwitchToBatch3?: () => void
}

interface Batch2Preset {
  readonly id: Batch2StateId
  readonly label: string
  readonly posture: ShellPosture
  readonly modeKind: WindowSillMode
  readonly drawerPinned: boolean
  readonly floatingDrawerOpen: boolean
  readonly panelShown: boolean
  readonly streaming: boolean
  readonly vialRatio: number
  readonly auraState: AmbientAuraState
  readonly permissionPreset: string
  readonly openVialPopover?: boolean
  readonly openModelPopover?: boolean
  readonly emptyWing?: boolean
  readonly memoryLoading?: boolean
  readonly memoryError?: string | null
  readonly showVersionPager?: boolean
}

const BATCH2_PRESETS: readonly Batch2Preset[] = [
  {
    id: 'b2-home',
    panelShown: false,
    label: '统一首屏',
    posture: 'home',
    modeKind: 'chat',
    drawerPinned: false,
    floatingDrawerOpen: false,
    streaming: false,
    vialRatio: 0,
    auraState: 'idle',
    permissionPreset: 'workspace-write',
  },
  {
    id: 'b2-chat',
    panelShown: false,
    label: '沉浸对话',
    posture: 'focus',
    modeKind: 'chat',
    drawerPinned: false,
    floatingDrawerOpen: false,
    streaming: false,
    vialRatio: 0.24,
    auraState: 'idle',
    permissionPreset: 'workspace-write',
    showVersionPager: true,
  },
  {
    id: 'b2-task',
    panelShown: true,
    label: '任务工程',
    posture: 'focus',
    modeKind: 'task',
    drawerPinned: true,
    floatingDrawerOpen: false,
    streaming: false,
    vialRatio: 0.62,
    auraState: 'warn',
    permissionPreset: 'full-access',
  },
  {
    id: 'b2-drawer',
    panelShown: false,
    label: '悬浮抽屉',
    posture: 'focus',
    modeKind: 'chat',
    drawerPinned: false,
    floatingDrawerOpen: true,
    streaming: false,
    vialRatio: 0.34,
    auraState: 'idle',
    permissionPreset: 'workspace-write',
  },
  {
    id: 'b2-prism-popovers',
    panelShown: false,
    label: '试管与滑块',
    posture: 'focus',
    modeKind: 'task',
    drawerPinned: false,
    floatingDrawerOpen: false,
    streaming: false,
    vialRatio: 0.78,
    auraState: 'done',
    permissionPreset: 'workspace-write',
    openVialPopover: false,
    openModelPopover: true,
    showVersionPager: true,
  },
  {
    id: 'b2-streaming',
    panelShown: false,
    label: '流式微光',
    posture: 'focus',
    modeKind: 'chat',
    drawerPinned: false,
    floatingDrawerOpen: false,
    streaming: true,
    vialRatio: 0.41,
    auraState: 'idle',
    permissionPreset: 'workspace-write',
  },
  {
    id: 'b2-states',
    panelShown: true,
    label: '边界态',
    posture: 'focus',
    modeKind: 'task',
    drawerPinned: false,
    floatingDrawerOpen: false,
    streaming: false,
    vialRatio: 0.92,
    auraState: 'danger',
    permissionPreset: 'read-only',
    emptyWing: false,
    memoryError: '检索服务暂时不可用，请稍后重试',
  },
  {
    id: 'b2-atlas',
    panelShown: false,
    label: '星图预留',
    posture: 'atlas',
    modeKind: 'chat',
    drawerPinned: false,
    floatingDrawerOpen: false,
    streaming: false,
    vialRatio: 0.24,
    auraState: 'idle',
    permissionPreset: 'workspace-write',
  },
]

const SAMPLE_CHARACTERS: readonly NavigationCharacterItem[] = [
  {
    agentId: 'assistant-a',
    displayName: '助手甲',
    accentColor: 'var(--apsis-warm)',
    presence: 'busy',
    activeSessionCount: 3,
    runningSessionCount: 1,
    latestSessionId: 's_demo_1',
  },
  {
    agentId: 'assistant-b',
    displayName: '研发助手',
    accentColor: 'var(--apsis-link)',
    presence: 'awake',
    activeSessionCount: 2,
    runningSessionCount: 0,
    latestSessionId: 's_demo_3',
  },
  {
    agentId: 'assistant-c',
    displayName: '资料整理',
    accentColor: 'var(--apsis-success)',
    presence: 'solo',
    activeSessionCount: 1,
    runningSessionCount: 0,
    latestSessionId: 's_demo_5',
  },
]

const NOW_MS = Date.now()
const DAY_MS = 24 * 60 * 60 * 1000

const SAMPLE_SESSIONS: readonly NavigationSessionItem[] = [
  {
    id: 's_demo_1',
    title: '空间壳骨架与微交互手感联调',
    agentId: 'assistant-a',
    modeKind: 'chat',
    workspaceId: 'ws_apsis',
    workspaceTitle: 'Apsis',
    updatedAt: NOW_MS - 120_000,
    running: false,
    pinned: true,
  },
  {
    id: 's_demo_2',
    title: '右翼全景手风琴与零空区规则',
    agentId: 'assistant-a',
    modeKind: 'task',
    workspaceId: 'ws_apsis',
    workspaceTitle: 'Apsis',
    updatedAt: NOW_MS - 3600_000,
    running: true,
  },
  {
    id: 's_demo_3',
    title: '检索索引增量刷新排查',
    agentId: 'assistant-b',
    modeKind: 'task',
    workspaceId: 'ws_core',
    workspaceTitle: 'CoreInfra',
    updatedAt: NOW_MS - DAY_MS - 1800_000,
    isFork: true,
  },
  {
    id: 's_demo_4',
    title: '夜间主题对比度校准记录',
    agentId: 'assistant-a',
    modeKind: 'chat',
    workspaceId: 'ws_apsis',
    workspaceTitle: 'Apsis',
    updatedAt: NOW_MS - 3 * DAY_MS,
  },
  {
    id: 's_demo_5',
    title: '离线文档归档与摘要提炼',
    agentId: 'assistant-c',
    modeKind: 'chat',
    workspaceId: 'ws_docs',
    workspaceTitle: 'Knowledge',
    updatedAt: NOW_MS - 4 * DAY_MS,
  },
]

const SAMPLE_MODEL_GROUPS: readonly PrismModelProviderGroupLike[] = [
  {
    id: 'google',
    name: 'Google',
    models: [
      {
        id: 'gemini-3-pro',
        name: 'Gemini 3 Pro',
        reasoning: {
          defaultEffort: 'high',
          efforts: [
            { id: 'none', name: '关闭' },
            { id: 'low', name: '低' },
            { id: 'medium', name: '中' },
            { id: 'high', name: '高' },
            { id: 'max', name: '极高' },
          ],
        },
      },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    models: [
      {
        id: 'claude-sonnet',
        name: 'Claude Sonnet',
        reasoning: {
          defaultEffort: 'medium',
          efforts: [
            { id: 'low', name: '低' },
            { id: 'medium', name: '中' },
            { id: 'high', name: '高' },
          ],
        },
      },
    ],
  },
  {
    id: 'qwen',
    name: 'Qwen',
    models: [
      {
        id: 'qwen3-coder',
        name: 'Qwen3-Coder',
      },
    ],
  },
]

const LONG_CODE_SAMPLE = Array.from(
  { length: 58 },
  (_, i) =>
    `export const springStep_${String(i + 1).padStart(2, '0')} = (t: number, zeta = 0.86, omega = 18.4) => Math.exp(-zeta * omega * t) * Math.cos(omega * Math.sqrt(1 - zeta * zeta) * t) // line ${i + 1}`,
).join('\n')

const OUTLINE_TURNS: readonly EdgeOutlineTurnItem[] = [
  { turn: 1, anchorKey: 'turn-1', prompt: '如何收掉通高三栏，改成贯通窗景和悬浮玻璃岛？' },
  { turn: 2, anchorKey: 'turn-2', prompt: '会话面板里除了记忆，还能看到哪些信息？' },
  { turn: 3, anchorKey: 'turn-3', prompt: '输入栏上下文试管和磁吸迟滞推理滑块的交互细节怎么落地？' },
  { turn: 4, anchorKey: 'turn-4', prompt: '给我一段 58 行的阻尼振子采样脚本，验证长代码块吸顶折叠与滚动补偿。' },
]

export function Batch2Showcase({
  initialState = 'b2-chat',
  initialTheme = 'nord',
  initialShowHud = true,
  onSwitchToBatch1,
  onSwitchToBatch3,
}: Batch2ShowcaseProps): ReactNode {
  const t = useMemo(() => createShellTranslator('zh'), [])
  const stageRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const modelTriggerRef = useRef<HTMLElement | null>(null)

  const [stateId, setStateId] = useState<Batch2StateId>(initialState)
  const [theme, setTheme] = useState<'nord' | 'graphite'>(initialTheme)
  const [showHud, setShowHud] = useState(initialShowHud)
  const [reducedMotion, setReducedMotion] = useState(false)
  const [appWidth, setAppWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1360,
  )
  const [metrics, setMetrics] = useState<ShellMetrics>(DEFAULT_SHELL_METRICS)

  const activePreset = useMemo(
    () => BATCH2_PRESETS.find(p => p.id === stateId) ?? BATCH2_PRESETS[1]!,
    [stateId],
  )

  const [posture, setPosture] = useState<ShellPosture>(activePreset.posture)
  const [modeKind, setModeKind] = useState<WindowSillMode>(activePreset.modeKind)
  const [activeAgentId, setActiveAgentId] = useState('assistant-a')
  const [activeSessionId, setActiveSessionId] = useState('s_demo_1')
  const [drawerPinned, setDrawerPinned] = useState(activePreset.drawerPinned)
  const [floatingDrawerOpen, setFloatingDrawerOpen] = useState(activePreset.floatingDrawerOpen)
  const [panelShown, setPanelShown] = useState(activePreset.panelShown)
  const [animateLayout, setAnimateLayout] = useState(false)
  const [memoryMode, setMemoryMode] = useState<ApsisSessionMemoryMode>('write')
  const [draft, setDraft] = useState('继续打磨 2560×1440 与 1360×860 双视口下的悬浮玻璃边缘层次')
  const [vialRatio, setVialRatio] = useState(activePreset.vialRatio)
  const [compacting, setCompacting] = useState(false)
  const [selectedModel, setSelectedModel] = useState<{
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }>({ provider: 'google', model: 'gemini-3-pro', reasoningEffort: 'high' })
  const [permissionPreset, setPermissionPreset] = useState(activePreset.permissionPreset)
  const [auraState, setAuraState] = useState<AmbientAuraState>(activePreset.auraState)
  const [sessions, setSessions] = useState<readonly NavigationSessionItem[]>(SAMPLE_SESSIONS)
  const [savedItems, setSavedItems] = useState([
    {
      itemId: 'm_new_1',
      text: '会话面板由右上角的按钮开关。阅读列保持原宽，终端和文件仍在右侧栏打开。',
      category: 'facts_and_prefs',
      src: ['s_demo_1'],
      sinceDate: '2026-12-01',
      source: 'remember' as const,
    },
    {
      itemId: 'm_new_2',
      text: '空态新建页与窗前首屏合并，零空区自动隐藏保持纯闲聊态轻盈清爽。',
      category: 'facts_and_prefs',
      src: ['s_demo_1#t2'],
      sinceDate: '2026-12-01',
      source: 'dreaming' as const,
    },
  ])
  const [versionIndex, setVersionIndex] = useState(1)

  const applyPreset = useCallback(
    (id: Batch2StateId) => {
      const preset = BATCH2_PRESETS.find(item => item.id === id)
      if (!preset) return
      setStateId(preset.id)
      setPosture(preset.posture)
      setModeKind(preset.modeKind)
      setDrawerPinned(preset.drawerPinned)
      setFloatingDrawerOpen(preset.floatingDrawerOpen)
      setPanelShown(preset.panelShown)
      setVialRatio(preset.vialRatio)
      setAuraState(preset.auraState)
      setPermissionPreset(preset.permissionPreset)
      setVersionIndex(1)
    },
    [],
  )

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const sync = (): void => {
      setMetrics(readShellMetrics(el))
      const width = Math.round(el.getBoundingClientRect().width)
      if (width > 0) setAppWidth(width)
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || posture !== 'focus') return
    const mgr = attachLongCodeFoldManager(el, { t })
    return () => mgr.dispose()
  }, [posture, stateId, t])

  // Expose deterministic hook for capture-batch2.mjs
  useEffect(() => {
    const w = window as unknown as {
      __batch2Controls?: Record<string, unknown>
    }
    w.__batch2Controls = {
      setState: applyPreset,
      setTheme,
      setReducedMotion,
      setDrawerPinned,
      setFloatingDrawerOpen,
      setPanelShown,
      setVialRatio,
      setAuraState,
      setModeKind,
      getSnapshot: () => ({
        stateId,
        theme,
        posture,
        modeKind,
        drawerPinned,
        floatingDrawerOpen,
        panelShown,
        appWidth,
        vialRatio,
        auraState,
        permissionPreset,
        selectedModel,
      }),
    }
    return () => {
      delete w.__batch2Controls
    }
  }, [
    applyPreset,
    stateId,
    theme,
    posture,
    modeKind,
    drawerPinned,
    floatingDrawerOpen,
    panelShown,
    appWidth,
    vialRatio,
    auraState,
    permissionPreset,
    selectedModel,
  ])

  const layoutState = useMemo<ApsisLayoutState>(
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
      spatialRailEnabled: true,
      drawerPinned,
      drawerPinnedRestoreOnToggle: false,
      drawerSearchFocusSeq: 0,
      floatingDrawerOpen,
      rightbarCardMode: 'docked-wing',
    }),
    [
      appWidth,
      posture,
      drawerPinned,
      floatingDrawerOpen,
    ],
  )

  const geometry = useMemo(
    () => resolveShellGeometry(layoutState, metrics),
    [layoutState, metrics],
  )

  const activeRailId: LeftRailActiveId =
    posture === 'atlas'
      ? 'atlas'
      : posture === 'home'
        ? 'home'
        : `character:${activeAgentId}`

  const wingData = useMemo(() => {
    if (activePreset.emptyWing) {
      return {
        memory: { recalled: [], saved: [] },
        artifacts: [] as readonly WingArtifactItem[],
        files: normalizeChangedFiles([]),
        media: aggregateContextMedia([], []),
        skills: { skills: aggregateActiveSkills({}), handoff: null },
      }
    }

    const isTask = modeKind !== 'chat'
    const sampleEvents: readonly WingSessionEventLike[] = [
      {
        type: 'user/message',
        data: {
          source: {
            kind: 'apsis:memory-recall',
            form: 'recall',
            agentId: activeAgentId,
            itemIds: ['m_rec_1', 'm_rec_2'],
            items: [
              {
                itemId: 'm_rec_1',
                sinceDate: '2026-11-25',
                sourceKind: 'session',
                category: 'facts_and_prefs',
              },
              {
                itemId: 'm_rec_2',
                sinceDate: '2026-11-29',
                sourceKind: 'manual',
                category: 'shared_facts',
              },
            ],
          },
          content: [
            {
              type: 'text',
              text:
                '- [m_rec_1 · since:2026-11-25] 默认配色选用 Nord 蓝灰底色配香槟暖点，单屏只保留一处主暖光。\n' +
                '- [m_rec_2 · since:2026-11-29] 验收屏幕固定为 2560×1440 1× DPR，禁止使用 0.5px 发丝线。',
            },
          ],
        },
      },
      ...(isTask
        ? [
            {
              type: 'user/message',
              data: {
                source: {
                  kind: 'apsis:task-handoff',
                  form: 'notice',
                  fromSessionId: 's_demo_1',
                  summary: '从单聊讨论转入任务窗继续收尾空间壳与双视口验证',
                },
                content: [],
              },
            },
          ]
        : []),
    ]

    return {
      memory: {
        recalled: aggregateRecalledMemories(sampleEvents),
        saved: normalizeSavedMemoryItems(savedItems, activeAgentId),
      },
      artifacts: (isTask
        ? [{ id: 'a1', title: '工作区结构图', kind: 'mermaid' }]
        : []) as readonly WingArtifactItem[],
      files: normalizeChangedFiles(
        isTask
          ? [
              { path: 'packages/ui-shell/src/client/shell/ApsisShellFrame.tsx', added: 142, deleted: 28, status: 'modified' },
              { path: 'packages/ui-shell/src/client/prism/ApsisContextVial.tsx', added: 318, deleted: 0, status: 'added' },
              { path: 'packages/ui-shell/src/client/wing/SessionMemory.tsx', added: 410, deleted: 0, status: 'added' },
            ]
          : [],
      ),
      media: aggregateContextMedia(
        sampleEvents,
        isTask
          ? [
              { id: 'att_1', name: 'master-2560x1440.png', mediaKind: 'image' as const, sizeBytes: 248_900 },
              { id: 'att_2', name: 'tokens.css', mediaKind: 'code' as const, sizeBytes: 18_420 },
            ]
          : [],
      ),
      skills: {
        skills: aggregateActiveSkills({
          sessionSkills: isTask
            ? ['design-tokens', 'playwright-capture', 'vitest-runner', 'lint', 'typecheck', 'build']
            : [],
          events: sampleEvents,
        }),
        handoff: resolveHandoffAnchor({
          events: sampleEvents,
          sessions: [],
          untitledFallback: t('drawer.untitled'),
        }),
      },
    }
  }, [activePreset.emptyWing, modeKind, activeAgentId, savedItems, t])

  const windowTokens = 200_000
  const usedTokens = Math.round(windowTokens * vialRatio)
  const systemTokens = Math.round(usedTokens * 0.16)
  const toolsTokens = Math.round(usedTokens * 0.22)
  const messageTokens = Math.max(0, usedTokens - systemTokens - toolsTokens)

  const renderComposer = (isHome: boolean): ReactNode => (
    <div className={styles.composerFrame}>
      <div className={styles.composerCard} data-composer-card="">
        <ApsisBorderBeam
          overlayOnly
          active={activePreset.streaming}
          reducedMotion={reducedMotion}
        />
        <textarea
          className={styles.composerInput}
          rows={isHome ? 2 : 2}
          value={isHome ? '' : draft}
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
              modeKind={modeKind}
              currentValue={permissionPreset}
              onSelectPreset={preset => setPermissionPreset(preset)}
              t={t}
            />
          </div>

          <div className={styles.composerRight}>
            {!isHome && (
              <ApsisContextVial
                pressure={{ projectedTokens: usedTokens, contextWindow: windowTokens }}
                breakdown={{ systemTokens, toolsTokens, messageTokens }}
                streaming={activePreset.streaming}
                compacting={compacting}
                reducedMotion={reducedMotion}
                onCompact={() => {
                  setCompacting(true)
                  setTimeout(() => {
                    setVialRatio(prev => Math.max(0.18, Number((prev * 0.48).toFixed(2))))
                    setCompacting(false)
                  }, 320)
                }}
                t={t}
              />
            )}
            <ApsisModelEffortPicker
              groups={SAMPLE_MODEL_GROUPS}
              current={selectedModel}
              onSelect={sel => setSelectedModel(sel)}
              t={t}
            />
            <ApsisMetalSend
              canSend={draft.trim().length > 0}
              running={activePreset.streaming}
              mode={activePreset.streaming ? 'stop' : 'send'}
              reflectTargetRef={modelTriggerRef}
              onSend={() => {
                if (isHome) {
                  setPosture('focus')
                  setStateId('b2-chat')
                }
              }}
              onStop={() => applyPreset('b2-chat')}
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
        if (!drawerPinned) setFloatingDrawerOpen(prev => !prev)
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
      sessions={sessions}
      activeSessionId={activeSessionId}
      activeCharacterId={activeAgentId}
      activeCharacterName={
        SAMPLE_CHARACTERS.find(c => c.agentId === activeAgentId)?.displayName ?? '助手甲'
      }
      pinned={drawerPinned}
      onTogglePin={next => {
        setAnimateLayout(true)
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
      onRenameSession={(sid, title) => {
        setSessions(prev => prev.map(s => (s.id === sid ? { ...s, title } : s)))
      }}
      previewDeleteSession={async sid => ({
        sessionId: sid,
        agentId: activeAgentId,
        cascadedSessionIds: [sid, `${sid}_fork`],
        affectedAgentIds: [activeAgentId],
        isLive: sid === activeSessionId || Boolean(sessions.find(s => s.id === sid)?.running),
      })}
      deleteSession={async sid => {
        setSessions(prev => prev.filter(s => s.id !== sid))
      }}
      t={t}
    />
  )

  // The standalone showcase has no DSH slot host. Preview the production rows in the
  // chat aside, outside shell geometry, leaving native tool tabs to the real host.
  const sessionPanel = panelShown && (
    <aside className={styles.sessionPanel} data-session-panel="docked" aria-label={t('wing.title')}>
      <details open data-session-panel-section="apsis-memory">
        <summary>{t('wing.section.memory')}</summary>
        <SessionMemory
          key={activeSessionId}
          data={wingData.memory}
          handoff={wingData.skills.handoff}
          onJumpToHandoffSource={setActiveSessionId}
          onForgetMemory={async id => setSavedItems(prev => prev.filter(item => item.itemId !== id))}
          memoryLoading={Boolean(activePreset.memoryLoading)}
          memoryError={activePreset.memoryError}
          onRetryLoadMemory={() => applyPreset('b2-chat')}
          t={t}
        />
      </details>
      {wingData.artifacts?.length ? (
        <details open data-session-panel-section="apsis-artifacts">
          <summary>{t('wing.section.artifacts')}</summary>
          <ArtifactRows items={wingData.artifacts} t={t} />
        </details>
      ) : null}
      {wingData.files.length > 0 && (
        <details open data-session-panel-section="apsis-files">
          <summary>{t('wing.section.files')}</summary>
          <FileRows items={wingData.files} t={t} />
        </details>
      )}
      {modeKind === 'task' && (
        <details open data-session-panel-section="apsis-btw">
          <summary>{t('btw.wing.sectionTitle')}</summary>
          <ApsisBtwBranchBadge t={t} parentSessionId={activeSessionId} onOpenBranch={setActiveSessionId}
            branches={[{
              sessionId: 's_demo_2', parentSessionId: activeSessionId, title: '窄屏下会挡住输入框吗？',
              firstQuestion: '', memoryMode: 'readonly', promoted: false, running: false, messageCount: 2,
              streamRevision: 1, createdAt: 1, updatedAt: 2, inheritedEventCount: 0, forkedAtSeq: 0,
            }]} />
        </details>
      )}
      {wingData.media.length > 0 && (
        <details open data-session-panel-section="apsis-media">
          <summary>{t('wing.section.media')}</summary>
          <MediaRows items={wingData.media} screenshots={[]} t={t} />
        </details>
      )}
      {wingData.skills.skills.length > 0 && (
        <details open data-session-panel-section="apsis-skills">
          <summary>{t('wing.section.skills')}</summary>
          <SkillRows items={wingData.skills.skills} t={t} />
        </details>
      )}
    </aside>
  )

  const mainContent =
    posture === 'atlas' ? (
      <div className={styles.homeWrap}>
        <button type="button" onClick={() => applyPreset('b2-chat')}>
          {t('atlas.window.maximizeFocus')}
        </button>
      </div>
    ) : posture === 'home' ? (
      <div className={styles.homeWrap}>
        <ApsisWindowSillHome
          characters={SAMPLE_CHARACTERS}
          activeAgentId={activeAgentId}
          modeKind={modeKind}
          workspaceLabel="D:/workspace/agy_workspace/Apsis"
          memory={{
            sessionId: 's_new',
            availability: 'ready',
            mode: memoryMode,
            isPendingDelete: false,
            isForkReadonly: false,
            locked: false,
            canSwitch: true,
            displayVariant: memoryMode === 'write' ? 'ghost' : 'pill',
          }}
          memorySnapshot={{
            agents: {
              'assistant-a': {
                soloAwaySummary: '整理了 4 条关于悬浮晶面材质与 1× 屏幕对比度的长期偏好',
                dreaming: { state: 'idle', lastCompletedAt: NOW_MS - 300_000, processedSessions: 2 },
                pendingGrowthProposals: [{ id: 'gp_1' }],
              },
            },
          }}
          onSelectAgent={id => setActiveAgentId(id)}
          onSelectMode={m => setModeKind(m)}
          onSelectMemoryMode={m => setMemoryMode(m)}
          composerSlot={renderComposer(true)}
          t={t}
        />
      </div>
    ) : (
      <div className={styles.focusStage}>
        <header className={styles.headerRow}>
          <div className={styles.headerCapsule}>
            <span className={styles.headerTitle}>空间壳骨架与微交互手感联调</span>
            <span className={styles.headerMetaChip}>
              {SAMPLE_CHARACTERS.find(c => c.agentId === activeAgentId)?.displayName} ·{' '}
              {modeKind === 'chat' ? t('chat.mode.chat') : t('chat.mode.task')}
            </span>
            {modeKind !== 'chat' && (
              <span className={styles.headerMetaChip}>Apsis</span>
            )}
            <ApsisHeaderMemoryControl
              memory={{
                sessionId: activeSessionId,
                availability: 'ready',
                mode: memoryMode,
                isPendingDelete: false,
                isForkReadonly: false,
                locked: true,
                canSwitch: false,
                displayVariant: memoryMode === 'write' ? 'ghost' : 'pill',
              }}
              t={t}
            />
          </div>
          <div className={styles.headerCorner}>
            <ApsisHeaderStatusUtilities
              web={{
                status: 'ready',
                enableWebSearch: true,
                fetchHealthy: true,
                routeKind: 'deepseek-native',
                resolvedProviderId: 'native',
                routeReason: '',
                readyProviderIds: ['native'],
                readyCount: 1,
                totalProviders: 1,
                hasSnapshot: true,
              }}
              background={{
                state: activePreset.streaming ? 'running' : 'idle',
                isActive: activePreset.streaming,
                runningCount: activePreset.streaming ? 1 : 0,
                queuedCount: 0,
                totalPendingCount: activePreset.streaming ? 1 : 0,
                foregroundBusy: activePreset.streaming,
                yieldCooldownActive: false,
                dreamingState: 'idle',
                runningTaskLabels: [],
                hasSnapshot: true,
              }}
              t={t}
            />
            <button
              type="button"
              className={`${styles.iconBtn} ${panelShown ? styles.iconBtnActive : ''}`}
              aria-label={t('wing.title')}
              title={t('wing.title')}
              data-session-panel-toggle=""
              aria-expanded={panelShown}
              onClick={() => setPanelShown(prev => !prev)}
            >
              ≡
            </button>
          </div>
        </header>
        {sessionPanel}

        <div ref={scrollRef} className={styles.scrollArea} data-conversation-scroll="">
          <div className={styles.readCol} data-chat-flow="">
            {stateId === 'b2-states' && (
              <div className={styles.errorBanner} role="alert">
                <span>连接中断：模型网关在 30 秒内未响应，已保留当前草稿。</span>
                <button type="button" className={styles.tailBtn} onClick={() => applyPreset('b2-chat')}>
                  {t('chat.error.retry')}
                </button>
              </div>
            )}

            <div className={styles.userTurn} data-chat-flow-kind="user" data-turn="1" data-turn-anchor="turn-1">
              <div className={styles.userText} data-message-bubble="">
                {OUTLINE_TURNS[0]!.prompt}
              </div>
            </div>
            <div className={styles.assistantTurn}>
              <div className={styles.assistantProse}>
                <p>
                  把原本通顶的左右隔断全部退掉，让 Nord 远景窗景 100% 贯通整块画布。左侧收成垂直居中悬浮的
                  <strong> 52px 角色与空间轨</strong>，点击角色直切会话，悬停再顺着解析解阻尼弹簧滑出贴合高度的会话抽屉。
                </p>
              </div>
            </div>

            <div className={styles.userTurn} data-chat-flow-kind="user" data-turn="2" data-turn-anchor="turn-2">
              <div className={styles.userText} data-message-bubble="">
                {OUTLINE_TURNS[1]!.prompt}
              </div>
            </div>
            <div className={styles.assistantTurn}>
              <div className={styles.assistantProse}>
                <p>
                  点右上角的 <strong>≡</strong>，可以查看对话产物、变更文件、旁路追问、附件和已启用技能。面板浮在对话上方，开合时正文留在原处。
                </p>
              </div>
            </div>

            <div className={styles.userTurn} data-chat-flow-kind="user" data-turn="3" data-turn-anchor="turn-3">
              <div className={styles.userText} data-message-bubble="">
                {OUTLINE_TURNS[2]!.prompt}
              </div>
            </div>
            <div className={styles.assistantTurn}>
              <ApsisTurnProcessView
                status="settled"
                stepCount={2}
                toolCallCount={1}
                durationMs={1060}
                t={t}
              />
              <div className={styles.assistantProse}>
                <p>
                  迷你晶面试管在静止态严格 <code>0fps</code>，只在流式输出时浮起极轻细泡；点击即按拼接顺序展开系统、工具与对话占比明细并支持一键 <code>/compact</code>。推理滑块往前推过 1/3 即磁吸升档，往回拉过 2/3 才降档防抖。
                </p>
              </div>
            </div>

            <div className={styles.userTurn} data-chat-flow-kind="user" data-turn="4" data-turn-anchor="turn-4">
              <div className={styles.userText} data-message-bubble="">
                {OUTLINE_TURNS[3]!.prompt}
              </div>
            </div>
            <div className={styles.assistantTurn}>
              {activePreset.streaming ? (
                <div className={styles.liveOrbRow} data-apsis-live-orb="true">
                  <ApsisThinkingOrb state="working" palette="warm-white" size={22} reducedMotion={reducedMotion} />
                  <span>正在流式组织回复并同步更新上下文液位…</span>
                </div>
              ) : (
                <>
                  <div className={styles.assistantProse}>
                    <p>
                      {versionIndex === 0
                        ? '（历史版本 1/2 预览）初版方案采用静态 cubic-bezier 近似曲线，在连续快速打断切换角色时容易出现轻微相位跳变。'
                        : '以下 58 行解析解阻尼谐振子采样示例会自动激活底部吸顶手动折叠条，折叠与展开时自动补偿滚动位置，视野零跳动：'}
                    </p>
                  </div>

                  {modeKind === 'task' && (
                    <div className={`md-code-block ${styles.codeBlockWrap}`}>
                      <div className={styles.codeBlockBanner} data-code-block-banner="">
                        <span>spring-sampler.ts · 58 lines</span>
                        <span>TypeScript</span>
                      </div>
                      <div data-code-block-content="">
                        <pre className={styles.codeBlockPre}>
                          <code>{LONG_CODE_SAMPLE}</code>
                        </pre>
                      </div>
                    </div>
                  )}

                  <div className={styles.turnTailBar} data-turn-tail="">
                    <button type="button" className={styles.tailBtn}>{t('chat.message.copy')}</button>
                    <ApsisRegenerateAction
                      isLastTurn
                      previousVersions={
                        activePreset.showVersionPager
                          ? [
                              {
                                version: 1,
                                replacedAt: '2026-12-01T08:40:00Z',
                                startSeq: 12,
                                endSeq: 16,
                                assistantText: '历史版本 1/2：初版采用静态贝塞尔近似。',
                              },
                            ]
                          : []
                      }
                      onRegenerate={async () => {
                        setVersionIndex(v => (v === 1 ? 0 : 1))
                      }}
                      onPreviewVersionChange={ver => setVersionIndex(ver === null ? 1 : 0)}
                      t={t}
                    />
                    <button type="button" className={styles.tailBtn}>{t('chat.message.forkShort')}</button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        <div className={styles.composerDockArea}>
          <div
            className={`${styles.warmPool} ${activePreset.streaming ? styles.warmPoolDim : ''}`}
            aria-hidden="true"
          />
          {renderComposer(false)}
        </div>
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
        animateLayout={animateLayout}
        railContent={railContent}
        sessionDrawerContent={sessionDrawerContent}
        drawerPinned={drawerPinned}
        floatingDrawerOpen={floatingDrawerOpen}
        onCloseFloatingDrawer={() => setFloatingDrawerOpen(false)}
        rightbarCardMode="docked-wing"
        mainContent={mainContent}
        bottomAuraContent={
          <ApsisAmbientAura
            state={auraState}
            reducedMotion={reducedMotion}
            onDoneAutoFade={() => setAuraState('idle')}
            t={t}
          />
        }
        edgeOutlineContent={
          posture === 'focus' ? (
            <ApsisEdgeOutline
              items={OUTLINE_TURNS}
              scrollContainer={scrollRef.current}
              reducedMotion={reducedMotion}
              t={t}
            />
          ) : null
        }
        t={t}
      />

      {showHud && (
        <div className={styles.hud} role="toolbar" aria-label="Batch 2 v0.3 Showcase Controls">
          {BATCH2_PRESETS.map(preset => (
            <button
              key={preset.id}
              type="button"
              className={`${styles.hudBtn} ${stateId === preset.id ? styles.hudBtnActive : ''}`}
              onClick={() => {
                setAnimateLayout(true)
                applyPreset(preset.id)
              }}
            >
              {preset.label}
            </button>
          ))}
          <span className={styles.hudSep} />
          <button
            type="button"
            className={styles.hudBtn}
            onClick={() => setTheme(prev => (prev === 'nord' ? 'graphite' : 'nord'))}
          >
            {theme === 'nord' ? 'Nord' : 'Graphite'}
          </button>
          <button
            type="button"
            className={`${styles.hudBtn} ${reducedMotion ? styles.hudBtnActive : ''}`}
            onClick={() => setReducedMotion(prev => !prev)}
          >
            减弱动效
          </button>
          {onSwitchToBatch3 && (
            <>
              <span className={styles.hudSep} />
              <button type="button" className={styles.hudBtn} onClick={onSwitchToBatch3}>
                Batch 3 · 雨窗
              </button>
            </>
          )}
          {onSwitchToBatch1 && (
            <>
              <span className={styles.hudSep} />
              <button type="button" className={styles.hudBtn} onClick={onSwitchToBatch1}>
                Batch 1
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
