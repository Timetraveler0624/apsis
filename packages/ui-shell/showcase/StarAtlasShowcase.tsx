import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ApsisStarAtlas3D,
  type AtlasNavigationCommand,
  type AtlasWorkspaceDescriptor,
} from '../src/client/atlas/index.js'
import { createShellTranslator } from '../src/client/i18n.js'
import {
  ApsisLeftRail,
  ApsisSessionDrawer,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from '../src/client/navigation/index.js'
import { ApsisShellView } from '../src/client/shell/ApsisShellFrame.js'
import {
  createApsisLayoutStore,
  resolveShellGeometry,
} from '../src/client/shell/layout-store.js'

const FIXED_NOW = Date.parse('2026-12-07T12:00:00.000Z')

const SHOWCASE_CHARACTERS: readonly NavigationCharacterItem[] = [
  {
    agentId: 'nova',
    displayName: 'Nova',
    bio: 'Systems architecture & visual interface design partner',
    accentColor: '#88C0D0',
    presence: 'busy',
    sessionCount: 28,
    latestSessionId: 'atlas-s1',
  },
  {
    agentId: 'mira',
    displayName: 'Mira',
    bio: 'Engineering craft, static analysis & codebase verification',
    accentColor: '#C8A882',
    presence: 'awake',
    sessionCount: 16,
    latestSessionId: 'atlas-s5',
  },
  {
    agentId: 'orion',
    displayName: 'Orion',
    bio: 'Deep literature synthesis & distributed telemetry',
    accentColor: '#B48EAD',
    presence: 'solo',
    sessionCount: 12,
    latestSessionId: 'atlas-s9',
  },
  {
    agentId: 'sol',
    displayName: 'Sol',
    bio: 'Shader pipelines, procedural acoustics & interactive media',
    accentColor: '#A3BE8C',
    presence: 'awake',
    sessionCount: 9,
    latestSessionId: 'atlas-s12',
  },
]

const SHOWCASE_WORKSPACES: readonly AtlasWorkspaceDescriptor[] = [
  { workspaceId: 'ws-apsis', title: 'Apsis Core', path: '/workspace/apsis' },
  { workspaceId: 'ws-render', title: 'Cosmos Shader', path: '/workspace/cosmos-shader' },
  { workspaceId: 'ws-notes', title: 'Research Vault', path: '/workspace/research-vault' },
]

function buildShowcaseSessions(): NavigationSessionItem[] {
  const hero: NavigationSessionItem[] = [
    {
      id: 'atlas-s1',
      title: '3D 星图 WebGL2 渲染管线与无接缝黑洞',
      agentId: 'nova',
      modeKind: 'creator',
      workspaceId: 'ws-apsis',
      workspaceTitle: 'Apsis Core',
      cwd: '/workspace/apsis',
      updatedAt: FIXED_NOW - 2 * 60_000,
      running: true,
      pinned: true,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-s2',
      title: '多会话悬浮窗智能平铺与布局还原',
      agentId: 'nova',
      modeKind: 'task',
      workspaceId: 'ws-apsis',
      workspaceTitle: 'Apsis Core',
      cwd: '/workspace/apsis',
      updatedAt: FIXED_NOW - 14 * 60_000,
      running: false,
      pinned: true,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-s3',
      title: '定时巡检：夜间依赖与安全审计摘要',
      agentId: 'nova',
      modeKind: 'chat',
      workspaceId: 'ws-apsis',
      workspaceTitle: 'Apsis Core',
      cwd: '/workspace/apsis',
      updatedAt: FIXED_NOW - 45 * 60_000,
      running: false,
      pinned: false,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: true,
      triggerRuleId: 'rule-night-audit',
      hasUnreadTrigger: true,
    },
    {
      id: 'atlas-s4',
      title: '柯伊伯星尘带千级历史会话渐进下沉',
      agentId: 'nova',
      modeKind: 'chat',
      workspaceId: 'ws-render',
      workspaceTitle: 'Cosmos Shader',
      cwd: '/workspace/cosmos-shader',
      updatedAt: FIXED_NOW - 120 * 60_000,
      running: false,
      pinned: false,
      archived: false,
      blank: false,
      isFork: true,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-s5',
      title: 'Artifacts 离线沙箱与 Mermaid 矢量导出',
      agentId: 'mira',
      modeKind: 'task',
      workspaceId: 'ws-apsis',
      workspaceTitle: 'Apsis Core',
      cwd: '/workspace/apsis',
      updatedAt: FIXED_NOW - 28 * 60_000,
      running: false,
      pinned: true,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-s6',
      title: 'Electron 跨平台安装包构建流水线',
      agentId: 'mira',
      modeKind: 'task',
      workspaceId: 'ws-apsis',
      workspaceTitle: 'Apsis Core',
      cwd: '/workspace/apsis',
      updatedAt: FIXED_NOW - 190 * 60_000,
      running: false,
      pinned: false,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-s9',
      title: '长期记忆混合检索召回评测与权重调优',
      agentId: 'orion',
      modeKind: 'chat',
      workspaceId: 'ws-notes',
      workspaceTitle: 'Research Vault',
      cwd: '/workspace/research-vault',
      updatedAt: FIXED_NOW - 95 * 60_000,
      running: false,
      pinned: true,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-s12',
      title: 'EVE 风格全景星空球面贴图与色板调和',
      agentId: 'sol',
      modeKind: 'creator',
      workspaceId: 'ws-render',
      workspaceTitle: 'Cosmos Shader',
      cwd: '/workspace/cosmos-shader',
      updatedAt: FIXED_NOW - 62 * 60_000,
      running: false,
      pinned: false,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-s13',
      title: '周末随笔：雨夜光线与声音笔记',
      agentId: 'sol',
      modeKind: 'chat',
      workspaceId: null,
      workspaceTitle: null,
      cwd: null,
      updatedAt: FIXED_NOW - 320 * 60_000,
      running: false,
      pinned: false,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
  ]

  // Add 64 historical sessions across partners so inner 4 rings + outer Kuiper Belt both populate richly!
  const agents = ['nova', 'mira', 'orion', 'sol'] as const
  const wsList = [
    { id: 'ws-apsis', title: 'Apsis Core', cwd: '/workspace/apsis' },
    { id: 'ws-render', title: 'Cosmos Shader', cwd: '/workspace/cosmos-shader' },
    { id: 'ws-notes', title: 'Research Vault', cwd: '/workspace/research-vault' },
    { id: null, title: null, cwd: null },
  ] as const

  for (let i = 0; i < 64; i += 1) {
    const ag = i < 36 ? 'nova' : agents[i % agents.length]!
    const ws = wsList[i % wsList.length]!
    hero.push({
      id: `atlas-hist-${i}`,
      title: `历史探索记录 #${i + 1}`,
      agentId: ag,
      modeKind: i % 3 === 0 ? 'task' : 'chat',
      workspaceId: ws.id,
      workspaceTitle: ws.title,
      cwd: ws.cwd,
      updatedAt: FIXED_NOW - (6 + i * 5) * 3600_000,
      running: false,
      pinned: false,
      archived: false,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    })
  }

  // Archived sessions orbiting the independent Black Hole Star System
  const archived: NavigationSessionItem[] = [
    {
      id: 'atlas-arch-1',
      title: 'Phase 3 原型：2D 力导向星图初稿',
      agentId: 'nova',
      modeKind: 'chat',
      workspaceId: 'ws-apsis',
      workspaceTitle: 'Apsis Core',
      cwd: '/workspace/apsis',
      updatedAt: FIXED_NOW - 18 * 86400_000,
      running: false,
      pinned: false,
      archived: true,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-arch-2',
      title: '旧版配置迁移核对记录',
      agentId: 'mira',
      modeKind: 'task',
      workspaceId: 'ws-apsis',
      workspaceTitle: 'Apsis Core',
      cwd: '/workspace/apsis',
      updatedAt: FIXED_NOW - 24 * 86400_000,
      running: false,
      pinned: false,
      archived: true,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
    {
      id: 'atlas-arch-3',
      title: '早期音景采样对比实验',
      agentId: 'sol',
      modeKind: 'creator',
      workspaceId: 'ws-render',
      workspaceTitle: 'Cosmos Shader',
      cwd: '/workspace/cosmos-shader',
      updatedAt: FIXED_NOW - 35 * 86400_000,
      running: false,
      pinned: false,
      archived: true,
      blank: false,
      isFork: false,
      isTriggerSession: false,
      triggerRuleId: null,
      hasUnreadTrigger: false,
    },
  ]

  return [...hero, ...archived]
}

function makeShowcaseEvents(sessionId: string) {
  const baseEvents = [
    {
      type: 'durable',
      event: {
        seq: 1,
        type: 'user/message',
        data: { content: '帮我确认一下 3D 星图行星轨道和产物卫星的排布逻辑，以及归档黑洞的交互手感。' },
      },
    },
    {
      type: 'durable',
      event: {
        seq: 2,
        type: 'assistant/message',
        data: {
          message: {
            content: [
              {
                type: 'text',
                text: [
                  '已完成真三维实时星图的 4-Pass WebGL2 管线与卫星轨道排布：',
                  '',
                  '- 活动会话前 24 颗分布在 4 条倾角内轨，其余平滑沉入柯伊伯星尘带；',
                  '- 每个会话的产物、修改代码与媒体作为小卫星环绕行星公转，悬停自动减速；',
                  '- 归档黑洞作为独立三维恒星系存在，支持点击拉近吸积盘只读检视或一键还原。',
                  '',
                  '```mermaid title="Star Atlas 3D LOD Flow"\ngraph LR\n  Galaxy --> System\n  System --> Planet\n  Planet --> Moons\n```',
                  '',
                  '```html title="Orbital Telemetry Card"\n<section><h3>Atlas Orbit Telemetry</h3><p>60fps WebGL2 + Fresnel Glass Planets</p></section>\n```',
                ].join('\n'),
              },
            ],
          },
        },
      },
    },
    {
      type: 'durable',
      event: {
        seq: 3,
        type: 'workspace/changes',
        data: {
          turn: 1,
          files: [
            { path: 'packages/ui-shell/src/client/atlas/atlasWebGLRenderer.ts', status: 'modified', added: 612, deleted: 0 },
            { path: 'packages/ui-shell/src/client/atlas/atlasCameraAndOrbits.ts', status: 'modified', added: 540, deleted: 12 },
            { path: 'packages/ui-shell/src/client/atlas/ApsisStarAtlas3D.tsx', status: 'added', added: 820, deleted: 0 },
            { path: 'packages/ui-shell/src/client/atlas/atlasWindowLayout.ts', status: 'added', added: 295, deleted: 0 },
            { path: 'packages/ui-shell/src/styles/tokens.css', status: 'modified', added: 71, deleted: 0 },
            { path: 'assets/nebula-lut.bin', status: 'added', added: 0, deleted: 0, binary: true },
          ],
        },
      },
    },
  ]

  if (sessionId === 'atlas-s1') {
    baseEvents.push({
      type: 'durable',
      event: {
        seq: 4,
        type: 'user/message',
        data: {
          content: [
            { type: 'text', text: '顺便附上刚录好的星空动态参考和光环截图。' },
            { type: 'file', mimeType: 'video/mp4', name: 'blackhole-lensing-pass.mp4' },
          ],
        },
      },
    } as never)
  }

  return baseEvents
}

export function StarAtlasShowcase(): ReactNode {
  const searchParams =
    typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null
  const theme = searchParams?.get('theme') ?? 'nord'
  const lang = searchParams?.get('lang') === 'en' ? 'en' : 'zh'
  const t = useMemo(() => createShellTranslator(lang), [lang])

  const [sessions, setSessions] = useState<NavigationSessionItem[]>(() => buildShowcaseSessions())
  const [drawerPinned, setDrawerPinned] = useState(false)
  const [floatingDrawerOpen, setFloatingDrawerOpen] = useState(false)
  const [hoveredDrawerSessionId, setHoveredDrawerSessionId] = useState<string | null>(null)
  const [navCommand, setNavCommand] = useState<AtlasNavigationCommand | null>(null)
  const navSeqRef = useRef(0)

  const layoutStore = useMemo(() => {
    const store = createApsisLayoutStore({ spatialRailEnabled: true })
    store.setAppWidth(typeof window !== 'undefined' ? window.innerWidth : 1440)
    store.setPosture('atlas')
    return store
  }, [])

  const geometry = useMemo(() => resolveShellGeometry(layoutStore.getState()), [layoutStore])

  const sessionEventsMapRef = useRef<Map<string, ReturnType<typeof makeShowcaseEvents>>>(new Map())
  const listenersBySessionRef = useRef<Map<string, Set<() => void>>>(new Map())

  const mockCtx = useMemo(() => {
    const getOrCreateEvents = (sid: string) => {
      let evs = sessionEventsMapRef.current.get(sid)
      if (!evs) {
        evs = makeShowcaseEvents(sid)
        sessionEventsMapRef.current.set(sid, evs)
      }
      return evs
    }
    const notify = (sid: string) => {
      for (const fn of [...(listenersBySessionRef.current.get(sid) ?? [])]) fn()
    }
    const makeBinding = (sid: string) => ({
      session: {
        getSnapshot: () => ({ running: false, loadingOlder: false }),
        subscribe: () => () => {},
        prompt: async (blocks: readonly { readonly text?: string }[]) => {
          const text = blocks.map(b => b.text ?? '').join('\n').trim()
          if (!text) return { ok: true }
          const evs = getOrCreateEvents(sid)
          const nextSeq = evs.length + 1
          evs.push({
            type: 'durable',
            event: { seq: nextSeq, type: 'user/message', data: { content: text } },
          })
          evs.push({
            type: 'durable',
            event: {
              seq: nextSeq + 1,
              type: 'assistant/message',
              data: {
                message: {
                  content: [{ type: 'text', text: `已收到：「${text}」——实时浮窗多会话通道工作正常。` }],
                },
              },
            },
          })
          notify(sid)
          return { ok: true }
        },
        cancel: async () => {},
      },
      eventSource: {
        getSnapshot: () => ({
          entries: [...getOrCreateEvents(sid)],
          hasMore: false,
        }),
        subscribe: (fn: () => void) => {
          let set = listenersBySessionRef.current.get(sid)
          if (!set) {
            set = new Set()
            listenersBySessionRef.current.set(sid, set)
          }
          set.add(fn)
          return () => {
            set?.delete(fn)
          }
        },
      },
    })

    return {
      get: (name: string) => {
        if (name === 'sessions') {
          return {
            binding: (sid: string) => makeBinding(sid),
            retain: (sid: string) => ({
              sessionId: sid,
              binding: makeBinding(sid),
              release: () => {},
            }),
          }
        }
        return undefined
      },
    }
  }, [])

  const groupChatSnapshot = useMemo(
    () => ({
      groups: [
        {
          sessionId: 'lounge-room-1',
          title: '星图架构联合评审厅',
          topic: '3D 实时星图、黑洞归档与浮窗平铺协作讨论',
          memberAgentIds: ['nova', 'mira', 'sol'],
          updatedAt: FIXED_NOW - 18 * 60_000,
        } as never,
        {
          sessionId: 'lounge-room-2',
          title: '桌面端发布前终检房间',
          topic: '跨平台打包与视觉验收清单',
          memberAgentIds: ['nova', 'mira', 'orion'],
          updatedAt: FIXED_NOW - 160 * 60_000,
        } as never,
      ],
    }),
    [],
  )

  const handleArchiveSession = useCallback(async (sessionId: string) => {
    setSessions(prev => prev.map(s => (s.id === sessionId ? { ...s, archived: true } : s)))
  }, [])

  const handleUnarchiveSession = useCallback(async (sessionId: string) => {
    setSessions(prev => prev.map(s => (s.id === sessionId ? { ...s, archived: false } : s)))
  }, [])

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    setSessions(prev => prev.filter(s => s.id !== sessionId))
  }, [])

  const loadArchivedHistory = useCallback(async (sessionId: string) => {
    return {
      messages: [
        { id: `${sessionId}-m1`, seq: 1, role: 'user' as const, text: '记录一下归档前的最终构思与要点。' },
        {
          id: `${sessionId}-m2`,
          seq: 2,
          role: 'assistant' as const,
          text: '已封存本轮实验参数，需要时可随时从黑洞星系还原回原恒星轨道。',
        },
      ],
      hasMore: false,
    }
  }, [])

  const railContent = useMemo(
    () => (
      <ApsisLeftRail
        activeId="atlas"
        characters={SHOWCASE_CHARACTERS}
        drawerOpen={drawerPinned || floatingDrawerOpen}
        onSelectAtlas={() => {
          navSeqRef.current += 1
          setNavCommand({ seq: navSeqRef.current, kind: 'fly-galaxy' })
        }}
        onSelectCharacter={agentId => {
          setFloatingDrawerOpen(false)
          navSeqRef.current += 1
          setNavCommand({ seq: navSeqRef.current, kind: 'fly-system', targetId: agentId })
        }}
        onHoverCharacter={() => {
          if (!drawerPinned) setFloatingDrawerOpen(true)
        }}
        t={t}
      />
    ),
    [drawerPinned, floatingDrawerOpen, t],
  )

  const sessionDrawerContent = useMemo(
    () => (
      <ApsisSessionDrawer
        sessions={sessions}
        pinned={drawerPinned}
        onTogglePin={setDrawerPinned}
        onSelectSession={sessionId => {
          if (!drawerPinned) setFloatingDrawerOpen(false)
          navSeqRef.current += 1
          setNavCommand({ seq: navSeqRef.current, kind: 'fly-planet', targetId: sessionId, openWindow: true })
        }}
        onHoverSession={setHoveredDrawerSessionId}
        onArchiveSession={handleArchiveSession}
        onUnarchiveSession={handleUnarchiveSession}
        t={t}
      />
    ),
    [sessions, drawerPinned, handleArchiveSession, handleUnarchiveSession, t],
  )

  return (
    <ApsisShellView
      geometry={geometry}
      theme={theme}
      posture="atlas"
      drawerOpen={false}
      railContent={railContent}
      sessionDrawerContent={sessionDrawerContent}
      drawerPinned={drawerPinned}
      floatingDrawerOpen={floatingDrawerOpen}
      onCloseFloatingDrawer={() => setFloatingDrawerOpen(false)}
      mainContent={
        <ApsisStarAtlas3D
          ctx={mockCtx}
          sessions={sessions}
          characters={SHOWCASE_CHARACTERS}
          workspaces={SHOWCASE_WORKSPACES}
          groupChatSnapshot={groupChatSnapshot}
          drawerPinned={drawerPinned}
          hoveredDrawerSessionId={hoveredDrawerSessionId}
          navigationCommand={navCommand}
          themeOverride={theme}
          onCollapseUnpinnedDrawer={() => setFloatingDrawerOpen(false)}
          onArchiveSession={handleArchiveSession}
          onUnarchiveSession={handleUnarchiveSession}
          onRestoreAndOpenSession={handleUnarchiveSession}
          loadArchivedHistory={loadArchivedHistory}
          previewDeleteSession={async sessionId => ({
            sessionId,
            agentId: 'nova',
            cascadedSessionIds: [sessionId],
            affectedAgentIds: ['nova'],
            isLive: false,
          })}
          deleteSession={handleDeleteSession}
          t={t}
        />
      }
      t={t}
    />
  )
}
