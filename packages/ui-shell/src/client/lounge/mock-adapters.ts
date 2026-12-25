import {
  isLoungeRoomArchived,
  normalizeApsisSessionId,
  type HostObservable,
} from '../chat/apsis-stores.js'
import { detectDocumentLocale } from '../i18n.js'
import { AGENT_ACCENT_PRESETS } from '../memory-page/avatar-utils.js'
import {
  prepareLoungeAttachments,
  type LoungeRetainRelease,
  type LoungeRetainRoomOptions,
} from './adapters.js'
import {
  LOUNGE_MAX_RELAY_HOPS,
  LOUNGE_MIN_MEMBERS,
  LOUNGE_MIN_RELAY_HOPS,
  type ApsisGroupCompactResultLike,
  type ApsisGroupEnqueuedRetryResultLike,
  type ApsisGroupMemoryMode,
  type ApsisGroupRoutingMode,
  type ApsisUserPersonaRecordLike,
  type LoungeAdapter,
  type LoungeCreateInput,
  type LoungeLiveDraft,
  type LoungeLocale,
  type LoungeLocaleSource,
  type LoungeMember,
  type LoungeMessage,
  type LoungeMockScenario,
  type LoungeRoomSummary,
  type LoungeRoomTimelineState,
  type LoungeRosterUpdateInput,
  type LoungeSendMessageInput,
  type LoungeSnapshot,
  type MockLoungeAdapterOptions,
} from './types.js'

function clampRelayHops(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(LOUNGE_MIN_RELAY_HOPS, Math.min(LOUNGE_MAX_RELAY_HOPS, Math.floor(raw)))
}

function normalizeRoutingMode(
  raw: unknown,
  fallback: ApsisGroupRoutingMode = 'mention_and_judge',
): ApsisGroupRoutingMode {
  if (raw === 'mention_and_judge' || raw === 'mention_only' || raw === 'round_robin') {
    return raw
  }
  return fallback
}

function normalizeMemoryMode(raw: unknown): ApsisGroupMemoryMode {
  return raw === 'incognito' ? 'incognito' : 'readonly'
}

function sortTimelineMessages(messages: readonly LoungeMessage[]): readonly LoungeMessage[] {
  return [...messages].sort((a, b) => {
    if (Boolean(a.optimistic) !== Boolean(b.optimistic)) {
      return a.optimistic ? 1 : -1
    }
    if (a.seq !== b.seq) return a.seq - b.seq
    return a.createdAt - b.createdAt
  })
}

function createEmptyTimeline(sessionId: string): LoungeRoomTimelineState {
  return {
    sessionId,
    messages: [],
    liveDrafts: [],
    hasMore: false,
    nextBeforeSeq: null,
    loading: false,
    loadingOlder: false,
    streamConnected: false,
    streamDisconnected: false,
    streamError: null,
    error: null,
  }
}

interface ObservableBox<T> {
  readonly observable: HostObservable<T>
  get(): T
  set(next: T): void
  update(updater: (prev: T) => T): void
  clear(): void
}

function createBox<T>(initial: T): ObservableBox<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    observable: {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    get: () => value,
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    update(updater) {
      const next = updater(value)
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    clear() {
      listeners.clear()
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeLocale(raw: unknown): LoungeLocale {
  if (typeof raw === 'string') {
    return raw.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }
  if (isRecord(raw) && typeof raw.active === 'string') {
    return raw.active.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }
  return detectDocumentLocale()
}

function attachLocaleMirror(
  source: LoungeLocaleSource,
  box: ObservableBox<LoungeLocale>,
  isDisposed: () => boolean,
): () => void {
  const sync = (): void => {
    if (isDisposed()) return
    box.set(normalizeLocale(source.getSnapshot()))
  }
  sync()
  return source.subscribe(sync)
}

// ---------------------------------------------------------------------------
// 2. Deterministic Mock Lounge Adapter (Showcase & Unit Tests — 7 Scenarios)
// ---------------------------------------------------------------------------

/** Fixed deterministic timestamp (`2026-12-03T12:00:00.000Z`) for reproducible Showcase screenshots. */
export const LOUNGE_MOCK_FIXED_NOW_MS = Date.UTC(2026, 11, 3, 12, 0, 0)

function createMockProfiles(): readonly LoungeMember[] {
  return [
    {
      agentId: 'architect',
      displayName: 'Architect',
      bio: 'System architecture, interfaces, and modular boundaries',
      accentColor: AGENT_ACCENT_PRESETS[0]!.hex,
      primaryModel: { provider: 'openai', model: 'gpt-5.2' },
    },
    {
      agentId: 'researcher',
      displayName: 'Researcher',
      bio: 'Technical research, benchmarks, and evidence synthesis',
      accentColor: AGENT_ACCENT_PRESETS[1]!.hex,
      primaryModel: { provider: 'anthropic', model: 'claude-sonnet-4' },
    },
    {
      agentId: 'critic',
      displayName: 'Critic',
      bio: 'Edge-case review, race detection, and failure-mode analysis',
      accentColor: AGENT_ACCENT_PRESETS[2]!.hex,
      primaryModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
    },
    {
      agentId: 'editor',
      displayName: 'Editor',
      bio: 'Documentation clarity, concise copy, and information hierarchy',
      accentColor: AGENT_ACCENT_PRESETS[5]!.hex,
      primaryModel: { provider: 'google', model: 'gemini-2.5-pro' },
    },
  ]
}

function createMockUserPersonas(isZh: boolean): readonly ApsisUserPersonaRecordLike[] {
  return [
    {
      personaId: 'reviewer-alex',
      displayName: isZh ? '主控审校' : 'Alex Chen',
      bio: isZh
        ? '系统设计与架构评审负责人，偏好清晰边界与低噪声结论。'
        : 'Systems architecture reviewer focused on clean interfaces and concise tradeoffs.',
    },
    {
      personaId: 'product-morgan',
      displayName: isZh ? '产品策划' : 'Morgan Lin',
      bio: isZh
        ? '关注交互节奏、信息层级与跨端可用性体验。'
        : 'Product lead focused on interaction pacing, clarity, and workflow ergonomics.',
    },
  ]
}

function resolveMockRoomIdentity(
  explicitPersonaId: string | undefined,
  userPersonas: readonly ApsisUserPersonaRecordLike[],
  defaultUserPersonaId: string | null,
  fallbackDisplayName: string,
): Pick<
  LoungeRoomSummary,
  | 'userPersonaId'
  | 'effectiveHumanDisplayName'
  | 'effectiveHumanBio'
  | 'effectiveHumanAvatar'
  | 'resolvedUserPersonaId'
  | 'userPersonaMissing'
> {
  const trimmed = explicitPersonaId?.trim() || ''
  if (trimmed) {
    const matched = userPersonas.find(p => p.personaId === trimmed)
    if (matched) {
      return {
        userPersonaId: matched.personaId,
        effectiveHumanDisplayName: matched.displayName.trim() || fallbackDisplayName,
        ...(matched.bio.trim() ? { effectiveHumanBio: matched.bio.trim() } : {}),
        ...(matched.avatar ? { effectiveHumanAvatar: matched.avatar } : {}),
        resolvedUserPersonaId: matched.personaId,
        userPersonaMissing: false,
      }
    }
    return {
      userPersonaId: trimmed,
      effectiveHumanDisplayName: fallbackDisplayName,
      resolvedUserPersonaId: null,
      userPersonaMissing: true,
    }
  }
  const active = defaultUserPersonaId
    ? userPersonas.find(p => p.personaId === defaultUserPersonaId)
    : undefined
  if (active) {
    return {
      effectiveHumanDisplayName: active.displayName.trim() || fallbackDisplayName,
      ...(active.bio.trim() ? { effectiveHumanBio: active.bio.trim() } : {}),
      ...(active.avatar ? { effectiveHumanAvatar: active.avatar } : {}),
      resolvedUserPersonaId: active.personaId,
      userPersonaMissing: false,
    }
  }
  return {
    effectiveHumanDisplayName: fallbackDisplayName,
    resolvedUserPersonaId: null,
    userPersonaMissing: false,
  }
}

function createSampleCodeMessage(isZh: boolean): string {
  if (isZh) {
    return [
      '### 建议采用按房间隔离的事件订阅',
      '',
      '为避免跨轮次切换时把上一位发言者的流式增量写错位置，每个实时草稿都必须以 `attemptId` 为主键并校验 `agentId`：',
      '',
      '```ts',
      'export interface StreamFrame {',
      '  readonly attemptId: string',
      '  readonly agentId: string',
      '  readonly deltaText?: string',
      '}',
      '',
      'export function appendDraftDelta(',
      '  drafts: Map<string, { agentId: string; text: string }>,',
      '  frame: StreamFrame,',
      '): void {',
      '  const entry = drafts.get(frame.attemptId)',
      '  if (!entry || entry.agentId !== frame.agentId) return',
      '  if (frame.deltaText) entry.text += frame.deltaText',
      '}',
      '```',
      '',
      '@Researcher 麻烦核对一下 `150ms` 节流窗口下快速接力时的实测延迟，再请 @Critic 看看中断边界。',
    ].join('\n')
  }
  return [
    '### Per-room isolated stream subscriptions',
    '',
    'To prevent cross-speaker misattribution during rapid relay handoffs, key every live draft by `attemptId` and guard on `agentId`:',
    '',
    '```ts',
    'export interface StreamFrame {',
    '  readonly attemptId: string',
    '  readonly agentId: string',
    '  readonly deltaText?: string',
    '}',
    '',
    'export function appendDraftDelta(',
    '  drafts: Map<string, { agentId: string; text: string }>,',
    '  frame: StreamFrame,',
    '): void {',
    '  const entry = drafts.get(frame.attemptId)',
    '  if (!entry || entry.agentId !== frame.agentId) return',
    '  if (frame.deltaText) entry.text += frame.deltaText',
    '}',
    '```',
    '',
    '@Researcher could you verify observed handoff latency under a `150ms` throttle, and @Critic check interrupt edge cases?',
  ].join('\n')
}

/**
 * Creates a deterministic, strictly neutral mock `LoungeAdapter` supporting all 7 Showcase scenarios:
 * `'active-chat' | 'relay-streaming' | 'mention-picker' | 'room-drawer' | 'create-room' | 'empty' | 'unavailable'`.
 */
export function createMockLoungeAdapter(
  scenarioOrOptions: LoungeMockScenario | MockLoungeAdapterOptions = 'active-chat',
): LoungeAdapter {
  const opts: MockLoungeAdapterOptions =
    typeof scenarioOrOptions === 'string' ? { scenario: scenarioOrOptions } : scenarioOrOptions
  const scenario: LoungeMockScenario = opts.scenario ?? 'active-chat'
  const nowMs = opts.nowMs ?? LOUNGE_MOCK_FIXED_NOW_MS
  const initialLocale: LoungeLocale = opts.initialLocale ?? 'zh'
  const isZh = initialLocale === 'zh'

  let disposed = false
  const profiles = createMockProfiles()
  const mockUserPersonas = createMockUserPersonas(isZh)
  const mockDefaultUserPersonaId = mockUserPersonas[0]?.personaId ?? null
  const mockFallbackHumanName = isZh ? '你' : 'User'
  const profileById = new Map<string, LoungeMember>(profiles.map(p => [p.agentId, p]))
  const pickMembers = (ids: readonly string[]): readonly LoungeMember[] =>
    ids.map(id => profileById.get(id)!).filter(Boolean)

  const iso = (offsetMinutes: number): string =>
    new Date(nowMs - offsetMinutes * 60_000).toISOString()

  const localeBox = createBox<LoungeLocale>(initialLocale)
  const cleanups: (() => void)[] = []
  if (opts.localeObservable) {
    cleanups.push(attachLocaleMirror(opts.localeObservable, localeBox, () => disposed))
  }

  let nextRoomSeq = 10
  let nextMsgSeq = 200

  const makeInitialState = (): LoungeSnapshot => {
    if (scenario === 'unavailable') {
      return {
        available: false,
        memoryConnected: true,
        defaultRoutingMode: 'mention_and_judge',
        defaultMaxRelayHops: 3,
        humanDisplayName: mockFallbackHumanName,
        interruptActiveStreamOnUserMessage: true,
        enablePerTurnMemoryRecall: true,
        sharePublicFactsInGroup: true,
        rooms: [],
        availableProfiles: profiles,
        userPersonas: mockUserPersonas,
        defaultUserPersonaId: mockDefaultUserPersonaId,
        activeRoomId: null,
        timelines: {},
        lastError: null,
      }
    }

    if (scenario === 'empty') {
      return {
        available: true,
        memoryConnected: true,
        defaultRoutingMode: 'mention_and_judge',
        defaultMaxRelayHops: 3,
        humanDisplayName: mockFallbackHumanName,
        interruptActiveStreamOnUserMessage: true,
        enablePerTurnMemoryRecall: true,
        sharePublicFactsInGroup: true,
        rooms: [],
        availableProfiles: profiles,
        userPersonas: mockUserPersonas,
        defaultUserPersonaId: mockDefaultUserPersonaId,
        activeRoomId: null,
        timelines: {},
        lastError: null,
      }
    }

    const room1MemberIds =
      scenario === 'mention-picker'
        ? (['architect', 'researcher', 'critic', 'editor'] as const)
        : (['architect', 'researcher', 'critic'] as const)

    const isStreamingScenario = scenario === 'relay-streaming'

    const room1: LoungeRoomSummary = {
      sessionId: 'room-arch-review',
      groupId: 'grp_arch0001',
      title: isZh ? '架构评审室' : 'Architecture Review',
      topic: isZh
        ? '多角色实时流隔离、接力预算与中性压缩边界'
        : 'Multi-speaker stream isolation, relay budget, and neutral compaction',
      state: 'loaded',
      memberAgentIds: [...room1MemberIds],
      members: pickMembers(room1MemberIds),
      maxRelayHops: 3,
      routingMode: 'mention_and_judge',
      memoryMode: 'readonly',
      memoryModeLocked: true,
      hideHumanIdentity: false,
      ...resolveMockRoomIdentity(
        undefined,
        mockUserPersonas,
        mockDefaultUserPersonaId,
        mockFallbackHumanName,
      ),
      relay: isStreamingScenario
        ? {
            phase: 'speaking',
            thinkingAgentId: 'researcher',
            activeSpeakerName: 'Researcher',
            activeAttemptId: 'mock-att-live-1',
            queuedAgentIds: ['critic'],
            remainingRelayHops: 2,
            interruptedByUser: false,
            activeTurn: 4,
            currentRelayHop: 1,
            lastSpeakerAgentId: 'architect',
          }
        : {
            phase: 'idle',
            thinkingAgentId: null,
            activeSpeakerName: null,
            activeAttemptId: null,
            queuedAgentIds: [],
            remainingRelayHops: 3,
            interruptedByUser: false,
            activeTurn: 3,
            currentRelayHop: 0,
            lastSpeakerAgentId: 'critic',
          },
      speakerAttributionCount: 3,
      createdAt: iso(95),
      updatedAt: iso(2),
    }

    const room2: LoungeRoomSummary = {
      sessionId: 'room-doc-polish',
      groupId: 'grp_docs0002',
      title: isZh ? '文档润色间' : 'Documentation Desk',
      topic: isZh ? '关闭记忆模式下审校发布说明与接口约定' : 'Review release notes and API docs with memory off',
      state: 'loaded',
      memberAgentIds: ['researcher', 'editor'],
      members: pickMembers(['researcher', 'editor']),
      maxRelayHops: 2,
      routingMode: 'round_robin',
      memoryMode: 'incognito',
      memoryModeLocked: false,
      hideHumanIdentity: false,
      ...resolveMockRoomIdentity(
        'product-morgan',
        mockUserPersonas,
        mockDefaultUserPersonaId,
        mockFallbackHumanName,
      ),
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 2,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
      },
      speakerAttributionCount: 0,
      createdAt: iso(180),
      updatedAt: iso(35),
    }

    const room3: LoungeRoomSummary = {
      sessionId: 'room-cold-archive',
      groupId: 'grp_cold0003',
      title: isZh ? '季度复盘档案' : 'Quarterly Retrospective',
      topic: isZh ? '已落盘的冷房间示例，点击后按需唤醒' : 'Persisted cold room activated on demand',
      state: 'indexed',
      memberAgentIds: ['architect', 'researcher', 'critic', 'editor'],
      members: pickMembers(['architect', 'researcher', 'critic', 'editor']),
      maxRelayHops: 4,
      routingMode: 'mention_only',
      memoryMode: 'readonly',
      memoryModeLocked: true,
      hideHumanIdentity: false,
      ...resolveMockRoomIdentity(
        undefined,
        mockUserPersonas,
        mockDefaultUserPersonaId,
        mockFallbackHumanName,
      ),
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 4,
        interruptedByUser: false,
        activeTurn: 6,
        currentRelayHop: 0,
        lastSpeakerAgentId: 'editor',
      },
      speakerAttributionCount: 6,
      createdAt: iso(1440),
      updatedAt: iso(320),
    }

    const arch = profileById.get('architect')!
    const res = profileById.get('researcher')!
    const crit = profileById.get('critic')!

    const room1Messages: LoungeMessage[] = [
      {
        id: 'mock-msg-compact-1',
        seq: 10,
        role: 'compaction',
        text: isZh
          ? '此前 6 轮讨论确认了三项共识：\n- 群聊房间复用标准会话持久化，但单独屏蔽单聊侧栏归属；\n- 每位成员发言前仅在内存投影阶段只读召回自身长期记忆，不回写；\n- 压缩纪要统一采用第三人称中性记录，自动剔除所有私有召回和推理片段。'
          : 'Summary of 6 earlier turns:\n- Group rooms reuse durable session storage while remaining isolated from single-chat drawers.\n- Each speaker performs ephemeral read-only personal recall during projection without writing back.\n- Compaction digests use neutral third-person notes and strip all private recalls and reasoning.',
        createdAt: nowMs - 40 * 60_000,
      },
      {
        id: 'mock-msg-user-1',
        seq: 11,
        role: 'user',
        text: isZh
          ? '@Architect @Critic 我们准备接入独立房间 SSE 流来绕过 150ms 节流，请给出一份最小可落地的增量归属方案，并检查中止竞态。'
          : '@Architect @Critic We are adding a dedicated per-room SSE stream to bypass the 150ms throttle. Propose a minimal delta attribution model and check interrupt races.',
        attachments: [
          {
            id: 'mock-att-spec',
            kind: 'file',
            name: 'relay-contract.md',
            mimeType: 'text/markdown',
            sizeBytes: 1842,
            textPreview: '# Relay Stream Contract — attemptId + agentId binding',
          },
        ],
        createdAt: nowMs - 14 * 60_000,
      },
      {
        id: 'mock-msg-arch-1',
        seq: 12,
        role: 'assistant',
        text: createSampleCodeMessage(isZh),
        createdAt: nowMs - 12 * 60_000,
        speaker: {
          agentId: arch.agentId,
          displayName: arch.displayName,
          accentColor: arch.accentColor,
          relayHop: 1,
          turn: 2,
          provider: 'openai',
          model: 'gpt-5.2',
          recallSummary: [
            {
              itemId: 'mem_arch_01',
              sinceDate: '2026-11-28',
              sourceKind: 'session',
              summary: isZh
                ? '群聊流式草稿按 attemptId + agentId 双键归属，防止快切跨人串台'
                : 'Key live drafts by attemptId + agentId to avoid cross-speaker bleed',
            },
            {
              itemId: 'mem_arch_02',
              sinceDate: '2026-12-01',
              sourceKind: 'manual',
              summary: isZh
                ? '冷房间按需唤醒后再绑定 SSE 实时流'
                : 'Wake indexed rooms before attaching per-room SSE stream',
            },
          ],
        },
      },
      {
        id: 'mock-msg-res-1',
        seq: 13,
        role: 'assistant',
        text: isZh
          ? '实测在连续两跳交接间隔小于 `90ms` 时，共享主题节流确实会把上一位发言者的尾帧和下一位首帧合并。独立房间流参考 [EventSource 规范](https://html.spec.whatwg.org/multipage/server-sent-events.html) 按帧直推后，端到端首字延迟稳定在 **35ms** 以内。'
          : 'Measured handoffs under `90ms` confirmed that shared-topic throttling coalesces tail and head frames across speakers. Direct per-room streaming per the [Server-Sent Events spec](https://html.spec.whatwg.org/multipage/server-sent-events.html) keeps first-token latency under **35ms**.',
        createdAt: nowMs - 9 * 60_000,
        speaker: {
          agentId: res.agentId,
          displayName: res.displayName,
          accentColor: res.accentColor,
          relayHop: 2,
          turn: 2,
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          recallSummary: [
            {
              itemId: 'mem_res_04',
              sinceDate: '2026-11-30',
              sourceKind: 'session',
              summary: isZh
                ? '150ms 共享节流会在 <90ms 交接时合并相邻发言帧'
                : '150ms shared throttle coalesces handoffs under 90ms',
            },
          ],
        },
      },
      {
        id: 'mock-msg-crit-1',
        seq: 14,
        role: 'assistant',
        text: isZh
          ? '> 中止竞态需要注意两点：\n\n1. `stop_relay` 后仍可能收到一条尾部 `stream_end(interrupted: true)`，草稿应保留直到 `message_committed` 落盘，避免画面闪烁。\n2. 手动执行中性压缩前必须校验 `thinkingAgentId === null && queuedAgentIds.length === 0`，否则返回 `409 APSIS_GROUP_BUSY`。'
          : '> Two edge cases to guard on interrupts:\n\n1. A trailing `stream_end(interrupted: true)` can arrive right after `stop_relay`; keep the draft visible until `message_committed` arrives to prevent flicker.\n2. Manual neutral compaction must reject active relays with `409 APSIS_GROUP_BUSY`.',
        createdAt: nowMs - 5 * 60_000,
        speaker: {
          agentId: crit.agentId,
          displayName: crit.displayName,
          accentColor: crit.accentColor,
          relayHop: 3,
          turn: 2,
          provider: 'deepseek',
          model: 'deepseek-reasoner',
        },
      },
    ]

    const liveDrafts: LoungeLiveDraft[] = isStreamingScenario
      ? [
          {
            attemptId: 'mock-att-live-1',
            sessionId: room1.sessionId,
            agentId: res.agentId,
            displayName: res.displayName,
            accentColor: res.accentColor,
            relayHop: 1,
            reasoning: isZh
              ? '正在比对冷房间唤醒与实时订阅的先后顺序，确保不会漏掉首条 relay_phase 事件…'
              : 'Comparing cold-room activation ordering against SSE attachment to ensure zero missed relay_phase events…',
            text: isZh
              ? '补充一条边界建议：当房间从 `indexed` 状态被唤醒时，先等待 `open_group` 返回 `loaded` 后再建立房间实时流，同时保持 `get_messages` 的乐观去重逻辑，这样即使首条消息紧随其后也不会出现重复气泡。'
              : 'One additional guard: when activating a cold `indexed` room, await `open_group` before attaching the per-room SSE stream while keeping optimistic deduplication active in `get_messages`…',
            startedAt: nowMs - 8_000,
          },
        ]
      : []

    return {
      available: true,
      roomsAuthoritative: true,
      memoryConnected: true,
      defaultRoutingMode: 'mention_and_judge',
      defaultMaxRelayHops: 3,
      humanDisplayName: mockFallbackHumanName,
      interruptActiveStreamOnUserMessage: true,
      enablePerTurnMemoryRecall: true,
      sharePublicFactsInGroup: true,
      rooms: [room1, room2, room3],
      availableProfiles: profiles,
      userPersonas: mockUserPersonas,
      defaultUserPersonaId: mockDefaultUserPersonaId,
      activeRoomId: scenario === 'create-room' ? null : room1.sessionId,
      timelines: {
        [room1.sessionId]: {
          sessionId: room1.sessionId,
          messages: room1Messages,
          liveDrafts,
          hasMore: true,
          nextBeforeSeq: 10,
          loading: false,
          loadingOlder: false,
          streamConnected: true,
          error: null,
        },
        [room2.sessionId]: {
          sessionId: room2.sessionId,
          messages: [],
          liveDrafts: [],
          hasMore: false,
          nextBeforeSeq: null,
          loading: false,
          loadingOlder: false,
          streamConnected: true,
          error: null,
        },
      },
      lastError: null,
    }
  }

  const stateBox = createBox<LoungeSnapshot>(makeInitialState())

  const updateState = (updater: (prev: LoungeSnapshot) => LoungeSnapshot): void => {
    if (!disposed) {
      stateBox.set(updater(stateBox.get()))
    }
  }

  const openRoom = async (sessionId: string): Promise<LoungeRoomSummary> => {
    const norm = normalizeApsisSessionId(sessionId)
    let found: LoungeRoomSummary | undefined
    updateState(prev => {
      const nextRooms = prev.rooms.map(room => {
        if (normalizeApsisSessionId(room.sessionId) !== norm) return room
        const activated: LoungeRoomSummary = { ...room, state: 'loaded' }
        found = activated
        return activated
      })
      const existingTimeline = prev.timelines[sessionId]
      return {
        ...prev,
        rooms: nextRooms,
        timelines: existingTimeline
          ? prev.timelines
          : {
              ...prev.timelines,
              [sessionId]: { ...createEmptyTimeline(sessionId), streamConnected: true },
            },
      }
    })
    if (!found) {
      const err = new Error(`Group room "${sessionId}" not found`) as Error & { code?: string }
      err.code = 'APSIS_GROUP_NOT_FOUND'
      throw err
    }
    return found
  }

  let mockSelectGen = 0

  const selectRoom = async (
    sessionId: string | null,
    _options?: { readonly forceRefresh?: boolean },
  ): Promise<void> => {
    if (disposed) return
    const gen = ++mockSelectGen
    if (!sessionId) {
      updateState(prev => ({ ...prev, activeRoomId: null }))
      return
    }
    const norm = normalizeApsisSessionId(sessionId)
    const target = stateBox.get().rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    const resolvedId = target?.sessionId ?? sessionId
    updateState(prev => ({
      ...prev,
      activeRoomId: resolvedId,
      timelines: prev.timelines[resolvedId]
        ? prev.timelines
        : {
            ...prev.timelines,
            [resolvedId]: {
              ...createEmptyTimeline(resolvedId),
              streamConnected: true,
            },
          },
    }))
    if (target?.state === 'indexed') {
      await api.openRoom(target.sessionId)
      if (disposed || mockSelectGen !== gen) return
    }
  }

  const loadMessages = async (sessionId: string): Promise<void> => {
    updateState(prev => {
      if (prev.timelines[sessionId]) return prev
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [sessionId]: { ...createEmptyTimeline(sessionId), streamConnected: true },
        },
      }
    })
  }

  const loadEarlierMessages = async (sessionId: string): Promise<void> => {
    const curLocale = localeBox.get()
    const zh = curLocale === 'zh'
    const arch = profileById.get('architect')!
    updateState(prev => {
      const tl = prev.timelines[sessionId]
      if (!tl || !tl.hasMore) return prev
      const earlier: LoungeMessage[] = [
        {
          id: `mock-earlier-u-${String(++nextMsgSeq)}`,
          seq: 1,
          role: 'user',
          text: zh
            ? '先对齐一下群聊房间和单聊侧栏的隔离规则吧。'
            : 'Let us align on isolation rules between group rooms and single-chat drawers first.',
          createdAt: nowMs - 75 * 60_000,
        },
        {
          id: `mock-earlier-a-${String(++nextMsgSeq)}`,
          seq: 2,
          role: 'assistant',
          text: zh
            ? '群聊会话标记为 `group` 并在侧栏过滤层直接排除，确保不会泄漏到默认角色的单聊列表中。'
            : 'Group sessions carry the `group` reason and are filtered out of single-character drawers so they never leak into the default profile list.',
          createdAt: nowMs - 72 * 60_000,
          speaker: {
            agentId: arch.agentId,
            displayName: arch.displayName,
            accentColor: arch.accentColor,
            relayHop: 1,
            turn: 1,
          },
        },
      ]
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...earlier, ...tl.messages]),
            hasMore: false,
            nextBeforeSeq: null,
          },
        },
      }
    })
  }

  const createRoom = async (
    input: LoungeCreateInput,
    createOpts?: { readonly shouldActivate?: () => boolean },
  ): Promise<LoungeRoomSummary> => {
    const distinctIds = [...new Set(input.memberAgentIds.filter(id => profileById.has(id)))]
    if (distinctIds.length < LOUNGE_MIN_MEMBERS) {
      const err = new Error('At least 2 members are required') as Error & { code?: string }
      err.code = 'APSIS_GROUP_BAD_REQUEST'
      throw err
    }
    const id = `room-mock-${String(++nextRoomSeq)}`
    const maxHops = clampRelayHops(input.maxRelayHops, 3)
    const createdAt = new Date(nowMs).toISOString()
    const currentSnap = stateBox.get()
    const trimmedPersonaId =
      typeof input.userPersonaId === 'string' && input.userPersonaId.trim()
        ? input.userPersonaId.trim()
        : undefined
    const roomIdentity = resolveMockRoomIdentity(
      trimmedPersonaId,
      currentSnap.userPersonas,
      currentSnap.defaultUserPersonaId,
      currentSnap.humanDisplayName,
    )
    const room: LoungeRoomSummary = {
      sessionId: id,
      groupId: `grp_mock${String(nextRoomSeq)}`,
      title: input.title?.trim() ?? '',
      topic: input.topic?.trim() ?? '',
      state: 'loaded',
      memberAgentIds: distinctIds,
      members: pickMembers(distinctIds),
      maxRelayHops: maxHops,
      routingMode: normalizeRoutingMode(input.routingMode),
      memoryMode: normalizeMemoryMode(input.memoryMode),
      memoryModeLocked: false,
      hideHumanIdentity: Boolean(input.hideHumanIdentity),
      ...roomIdentity,
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: maxHops,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
      },
      speakerAttributionCount: 0,
      createdAt,
      updatedAt: createdAt,
    }

    const shouldActivate = createOpts?.shouldActivate ? createOpts.shouldActivate() : true
    if (shouldActivate) {
      mockSelectGen += 1
    }
    updateState(prev => ({
      ...prev,
      rooms: [room, ...prev.rooms],
      activeRoomId: shouldActivate ? room.sessionId : prev.activeRoomId,
      timelines: {
        ...prev.timelines,
        [room.sessionId]: { ...createEmptyTimeline(room.sessionId), streamConnected: true },
      },
    }))
    return room
  }

  const updateRoom = async (input: LoungeRosterUpdateInput): Promise<LoungeRoomSummary> => {
    const norm = normalizeApsisSessionId(input.sessionId)
    let updated: LoungeRoomSummary | undefined
    updateState(prev => {
      const nextRooms = prev.rooms.map(room => {
        if (normalizeApsisSessionId(room.sessionId) !== norm) return room
        const nextMemberIds =
          input.memberAgentIds !== undefined
            ? [...new Set(input.memberAgentIds.filter(id => profileById.has(id)))]
            : [...room.memberAgentIds]
        if (nextMemberIds.length < LOUNGE_MIN_MEMBERS) {
          const err = new Error('At least 2 members are required') as Error & { code?: string }
          err.code = 'APSIS_GROUP_BAD_REQUEST'
          throw err
        }
        const nextMaxHops =
          input.maxRelayHops !== undefined
            ? clampRelayHops(input.maxRelayHops, room.maxRelayHops)
            : room.maxRelayHops
        const nextQueued = room.relay.queuedAgentIds.filter(id => nextMemberIds.includes(id))
        const nextExplicitPersonaId =
          input.userPersonaId === undefined
            ? room.userPersonaId
            : typeof input.userPersonaId === 'string' && input.userPersonaId.trim()
              ? input.userPersonaId.trim()
              : undefined
        const nextIdentity =
          input.userPersonaId !== undefined
            ? resolveMockRoomIdentity(
                nextExplicitPersonaId,
                prev.userPersonas,
                prev.defaultUserPersonaId,
                prev.humanDisplayName,
              )
            : null
        const {
          userPersonaId: _prevPersonaId,
          effectiveHumanDisplayName: _prevEffectiveName,
          effectiveHumanBio: _prevEffectiveBio,
          effectiveHumanAvatar: _prevEffectiveAvatar,
          resolvedUserPersonaId: _prevResolvedId,
          userPersonaMissing: _prevMissing,
          ...roomWithoutIdentity
        } = room
        const nextRoom: LoungeRoomSummary = {
          ...(nextIdentity ? roomWithoutIdentity : room),
          ...(nextIdentity ?? {}),
          title: input.title !== undefined ? input.title.trim() : room.title,
          topic:
            input.topic !== undefined
              ? input.topic.trim()
              : room.topic,
          memberAgentIds: nextMemberIds,
          members: pickMembers(nextMemberIds),
          maxRelayHops: nextMaxHops,
          routingMode:
            input.routingMode !== undefined
              ? normalizeRoutingMode(input.routingMode, room.routingMode)
              : room.routingMode,
          hideHumanIdentity:
            input.hideHumanIdentity !== undefined
              ? input.hideHumanIdentity
              : room.hideHumanIdentity,
          relay: {
            ...room.relay,
            queuedAgentIds: nextQueued,
            remainingRelayHops: Math.min(room.relay.remainingRelayHops, nextMaxHops),
          },
          updatedAt: new Date(nowMs).toISOString(),
        }
        updated = nextRoom
        return nextRoom
      })
      return { ...prev, rooms: nextRooms }
    })

    if (!updated) {
      const err = new Error(`Group room "${input.sessionId}" not found`) as Error & { code?: string }
      err.code = 'APSIS_GROUP_NOT_FOUND'
      throw err
    }
    return updated
  }

  const sendMessage = async (input: LoungeSendMessageInput): Promise<void> => {
    const trimmed = typeof input.text === 'string' ? input.text.trim() : ''
    const drafts = input.attachments ?? []
    if (!trimmed && drafts.length === 0) return

    const norm = normalizeApsisSessionId(input.sessionId)
    const curLocale = localeBox.get()
    const zh = curLocale === 'zh'

    updateState(prev => {
      const room = prev.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!room) return prev
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      const maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      const userMsg: LoungeMessage = {
        id: `mock-u-${String(++nextMsgSeq)}`,
        seq: maxSeq + 1,
        role: 'user',
        text: trimmed,
        ...(room.effectiveHumanDisplayName
          ? { senderDisplayName: room.effectiveHumanDisplayName }
          : {}),
        ...(drafts.length > 0
          ? {
              attachments: drafts.map(att => ({
                id: att.id,
                kind: att.kind,
                name: att.name,
                mimeType: att.mimeType,
                sizeBytes: att.sizeBytes,
                ...(att.previewUrl ? { previewUrl: att.previewUrl } : {}),
                ...(att.textPreview ? { textPreview: att.textPreview } : {}),
              })),
            }
          : {}),
        createdAt: nowMs,
      }

      // Deterministic mock reply from first mentioned member or first roster member.
      const lower = trimmed.toLowerCase()
      const mentioned = room.members.find(
        m =>
          lower.includes(`@${m.agentId.toLowerCase()}`) ||
          lower.includes(`@${m.displayName.toLowerCase()}`),
      )
      const responder = mentioned ?? room.members[0]!
      const replyMsg: LoungeMessage = {
        id: `mock-a-${String(++nextMsgSeq)}`,
        seq: maxSeq + 2,
        role: 'assistant',
        text: zh
          ? `收到，我这边顺着「${trimmed.slice(0, 48) || '附件内容'}」先整理一个要点方案供大家评审。`
          : `Got it — outlining a concise proposal for "${trimmed.slice(0, 48) || 'the attachment'}" for the room to review.`,
        createdAt: nowMs + 1000,
        speaker: {
          agentId: responder.agentId,
          displayName: responder.displayName,
          accentColor: responder.accentColor,
          relayHop: 1,
          turn: room.relay.activeTurn + 1,
        },
      }

      const nextRoom: LoungeRoomSummary = {
        ...room,
        memoryModeLocked: true,
        speakerAttributionCount: room.speakerAttributionCount + 1,
        relay: {
          ...room.relay,
          phase: 'idle',
          thinkingAgentId: null,
          activeSpeakerName: null,
          activeAttemptId: null,
          queuedAgentIds: [],
          remainingRelayHops: Math.max(0, room.maxRelayHops - 1),
          interruptedByUser: false,
          activeTurn: room.relay.activeTurn + 1,
          currentRelayHop: 1,
          lastSpeakerAgentId: responder.agentId,
        },
        updatedAt: new Date(nowMs + 1000).toISOString(),
      }

      return {
        ...prev,
        rooms: prev.rooms.map(r => (r.sessionId === room.sessionId ? nextRoom : r)),
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, userMsg, replyMsg]),
            liveDrafts: [],
          },
        },
      }
    })
  }

  const stopRelay = async (sessionId: string): Promise<void> => {
    const norm = normalizeApsisSessionId(sessionId)
    updateState(prev => {
      const room = prev.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!room) return prev
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      let maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      const committedPartials: LoungeMessage[] = tl.liveDrafts
        .filter(d => d.text.trim().length > 0)
        .map(d => ({
          id: `mock-int-${String(++nextMsgSeq)}`,
          seq: ++maxSeq,
          role: 'assistant',
          text: d.text,
          ...(d.reasoning ? { reasoning: d.reasoning } : {}),
          createdAt: nowMs,
          interrupted: true,
          speaker: {
            agentId: d.agentId,
            displayName: d.displayName,
            accentColor: d.accentColor,
            ...(d.avatar ? { avatar: d.avatar } : {}),
            relayHop: d.relayHop,
            turn: room.relay.activeTurn,
          },
        }))

      const nextRoom: LoungeRoomSummary = {
        ...room,
        relay: {
          ...room.relay,
          phase: 'idle',
          thinkingAgentId: null,
          activeSpeakerName: null,
          activeAttemptId: null,
          queuedAgentIds: [],
          remainingRelayHops: 0,
          interruptedByUser: true,
        },
      }

      return {
        ...prev,
        rooms: prev.rooms.map(r => (r.sessionId === room.sessionId ? nextRoom : r)),
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, ...committedPartials]),
            liveDrafts: [],
          },
        },
      }
    })
  }

  const retrySpeaker = async (
    sessionId: string,
    opts?: { readonly messageId?: string; readonly agentId?: string },
  ): Promise<ApsisGroupEnqueuedRetryResultLike | void> => {
    const norm = normalizeApsisSessionId(sessionId)
    const zh = localeBox.get() === 'zh'
    let enqueued: ApsisGroupEnqueuedRetryResultLike | undefined
    updateState(prev => {
      const room = prev.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!room) return prev
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      const failedMsg = opts?.messageId
        ? tl.messages.find(m => m.id === opts.messageId)
        : undefined
      const targetAgentId = opts?.agentId ?? failedMsg?.speaker?.agentId ?? room.members[0]?.agentId
      const responder =
        room.members.find(m => m.agentId === targetAgentId) ??
        (targetAgentId ? profileById.get(targetAgentId) : undefined) ??
        room.members[0]
      if (!responder) return prev
      const maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      const nextTurn = room.relay.activeTurn + 1
      const replyMsg: LoungeMessage = {
        id: `mock-retry-${String(++nextMsgSeq)}`,
        seq: maxSeq + 1,
        role: 'assistant',
        text: zh
          ? '已重新整理回复：刚才的连接抖动已恢复，这里补上完整结论。'
          : 'Retried reply: transient error cleared, here is the complete follow-up.',
        createdAt: nowMs + 1500,
        speaker: {
          agentId: responder.agentId,
          displayName: responder.displayName,
          accentColor: responder.accentColor,
          relayHop: 1,
          turn: nextTurn,
          ...(failedMsg ? { retryOfMessageId: failedMsg.id } : {}),
        },
      }
      enqueued = {
        accepted: true,
        sessionId: room.sessionId,
        turn: nextTurn,
        agentId: responder.agentId,
        ...(failedMsg ? { retryOfMessageId: failedMsg.id } : {}),
        mode: 'direct',
      }
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, replyMsg]),
          },
        },
      }
    })
    return enqueued
  }

  const compactRoom = async (sessionId: string): Promise<ApsisGroupCompactResultLike> => {
    const norm = normalizeApsisSessionId(sessionId)
    const snap = stateBox.get()
    const room = snap.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    if (!room) {
      const err = new Error(`Group room "${sessionId}" not found`) as Error & { code?: string }
      err.code = 'APSIS_GROUP_NOT_FOUND'
      throw err
    }
    if (room.relay.thinkingAgentId !== null || room.relay.queuedAgentIds.length > 0) {
      const err = new Error('Cannot compact while relay is active') as Error & { code?: string }
      err.code = 'APSIS_GROUP_BUSY'
      throw err
    }

    const zh = localeBox.get() === 'zh'
    let shadowedSeqs: number[] = []
    let compactionId = ''
    updateState(prev => {
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      const maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      shadowedSeqs = tl.messages.filter(m => m.role !== 'compaction').map(m => m.seq)
      compactionId = `mock-compact-${String(++nextMsgSeq)}`
      const compMsg: LoungeMessage = {
        id: compactionId,
        seq: maxSeq + 1,
        role: 'compaction',
        text: zh
          ? '已将当前房间的历史讨论浓缩为第三人称中性纪要，并保留最近上下文。'
          : 'Earlier room turns were condensed into a neutral third-person digest while preserving recent context.',
        createdAt: nowMs,
      }
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, compMsg]),
          },
        },
      }
    })
    return { compacted: true, compactionId, shadowedSeqs }
  }

  const deleteRoom = async (
    sessionId: string,
    deleteOpts?: { readonly archivedSessionIds?: ReadonlySet<string> },
  ): Promise<void> => {
    const norm = normalizeApsisSessionId(sessionId)
    mockSelectGen += 1
    let nextActiveToSelect: string | null = null
    updateState(prev => {
      const nextRooms = prev.rooms.filter(r => normalizeApsisSessionId(r.sessionId) !== norm)
      const nextTimelines = { ...prev.timelines }
      delete nextTimelines[sessionId]
      const isDeletingActive =
        prev.activeRoomId && normalizeApsisSessionId(prev.activeRoomId) === norm
      const archiveSet = deleteOpts?.archivedSessionIds ?? null
      const nextActive = isDeletingActive
        ? (nextRooms.find(r => !isLoungeRoomArchived(r.sessionId, archiveSet))?.sessionId ??
          nextRooms[0]?.sessionId ??
          null)
        : prev.activeRoomId
      if (isDeletingActive && nextActive) {
        nextActiveToSelect = nextActive
      }
      return {
        ...prev,
        rooms: nextRooms,
        activeRoomId: nextActive,
        timelines: nextTimelines,
      }
    })
    if (nextActiveToSelect) {
      await api.selectRoom(nextActiveToSelect).catch(() => {})
    }
  }

  const retainRoom = (
    sessionId: string,
    _options?: LoungeRetainRoomOptions,
  ): LoungeRetainRelease => {
    if (disposed) {
      return Object.assign(() => {}, { setActive: () => {} })
    }
    const trimmed = sessionId.trim()
    const norm = normalizeApsisSessionId(trimmed)
    if (!trimmed || !norm) {
      return Object.assign(() => {}, { setActive: () => {} })
    }
    const target = stateBox.get().rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    if (target?.state === 'indexed') {
      void api.openRoom(target.sessionId).catch(() => {})
    } else if (target) {
      void loadMessages(target.sessionId).catch(() => {})
    }
    let released = false
    const releaseFn = () => {
      if (released) return
      released = true
    }
    return Object.assign(releaseFn, { setActive: () => {} })
  }

  const reconnectRoom = async (sessionId: string): Promise<void> => {
    if (disposed) return
    const trimmed = sessionId.trim()
    const norm = normalizeApsisSessionId(trimmed)
    if (!trimmed || !norm) return
    const target = stateBox.get().rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    const resolvedId = target?.sessionId ?? trimmed
    if (target?.state === 'indexed') {
      await api.openRoom(target.sessionId)
    }
    updateState(prev => {
      const existing = prev.timelines[resolvedId] ?? createEmptyTimeline(resolvedId)
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [resolvedId]: {
            ...existing,
            streamConnected: true,
            streamDisconnected: false,
            streamClosed: false,
            streamError: null,
            error: null,
          },
        },
      }
    })
  }

  const api: LoungeAdapter = {
    state: stateBox.observable,
    locale: localeBox.observable,
    setLocale(next) {
      if (!disposed) {
        localeBox.set(next)
      }
    },
    async refresh() {
      // Deterministic mock state is already current.
    },
    selectRoom,
    retainRoom,
    reconnectRoom,
    openRoom,
    loadMessages,
    loadEarlierMessages,
    createRoom,
    clearStreamError(sessionId) {
      const norm = normalizeApsisSessionId(sessionId)
      updateState(prev => {
        const entry = Object.entries(prev.timelines).find(
          ([key]) => normalizeApsisSessionId(key) === norm,
        )
        if (!entry || !entry[1].streamError) return prev
        return {
          ...prev,
          timelines: {
            ...prev.timelines,
            [entry[0]]: { ...entry[1], streamError: null },
          },
        }
      })
    },
    updateRoom,
    sendMessage,
    stopRelay,
    retrySpeaker,
    compactRoom,
    deleteRoom,
    prepareAttachments: prepareLoungeAttachments,
    dispose() {
      if (disposed) return
      disposed = true
      for (const cleanup of [...cleanups].reverse()) {
        cleanup()
      }
      cleanups.length = 0
      stateBox.clear()
      localeBox.clear()
    },
  }

  return api
}
