import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  APSIS_SHELL_EN,
  APSIS_SHELL_LOCALE_NS,
  APSIS_SHELL_ZH,
  createShellTranslator,
  type ApsisShellLocaleKey,
} from '../src/client/i18n.js'
import {
  beginSessionMemorySwitch,
  classifyApsisPresetModeKind,
  createApsisStoreHooks,
  getSessionMemoryError,
  hasPendingSessionMemorySwitch,
  includesSessionId,
  isMemorySessionModeLockedError,
  lookupBySessionId,
  normalizeApsisSessionId,
  readApsisClients,
  resetSessionMemorySyncForTest,
  resolveBackgroundActivityView,
  resolveSessionAgentView,
  resolveSessionMemoryView,
  resolveWebStatusView,
  setSessionMemoryError,
  shallowEqualRecord,
  subscribeSessionMemorySync,
  useApsisStore,
  useApsisStoreSlice,
  waitForSessionMemorySwitch,
  type ApsisAgentProfileSnapshotLike,
  type ApsisCoreInfraSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisWebProvidersSnapshotLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import {
  buildProcessSummary,
  classifyProcessStep,
  extractRecallPreviewsFromContent,
  formatProcessDuration,
  parseMemoryRecallSource,
  resolveProcessPresentation,
  toggleExpandedStepId,
} from '../src/client/chat/process-model.js'

function createMockObservable<T>(initial: T): HostObservable<T> & { set(next: T): void } {
  let current = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      current = next
      for (const listener of [...listeners]) listener()
    },
  }
}

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1] ?? '').sort()
}

describe('i18n bilingual parity, Batch 0 preservation & copy neutrality', () => {
  it('preserves all Batch 0 keys untouched and keeps APSIS_SHELL_ZH / APSIS_SHELL_EN 100% aligned', () => {
    expect(APSIS_SHELL_LOCALE_NS).toBe('apsis.shell')

    const batch0Keys: readonly ApsisShellLocaleKey[] = [
      'brand.title',
      'slotError.title',
      'slotError.plugin',
      'slotError.reload',
      'slotError.unknownPlugin',
      'shellError.title',
      'shellError.reload',
      'shellError.switchNative',
      'shellError.switching',
      'shellError.switchFailed',
      'shortcut.toggleSidebar',
      'resize.rightbar',
    ]
    for (const key of batch0Keys) {
      expect(APSIS_SHELL_ZH[key].trim().length).toBeGreaterThan(0)
      expect(APSIS_SHELL_EN[key].trim().length).toBeGreaterThan(0)
    }

    const zhKeys = Object.keys(APSIS_SHELL_ZH).sort()
    const enKeys = Object.keys(APSIS_SHELL_EN).sort()
    expect(enKeys).toEqual(zhKeys)

    for (const key of zhKeys as ApsisShellLocaleKey[]) {
      const zhVal = APSIS_SHELL_ZH[key]
      const enVal = APSIS_SHELL_EN[key]
      expect(zhVal.trim().length, `empty ZH value for ${key}`).toBeGreaterThan(0)
      expect(enVal.trim().length, `empty EN value for ${key}`).toBeGreaterThan(0)
      expect(extractPlaceholders(enVal), `placeholder mismatch for ${key}`).toEqual(
        extractPlaceholders(zhVal),
      )
    }
  })

  it('enforces neutral product copy without hardcoded persona prose or disclaimer fluff', () => {
    const forbiddenPersonaTerms = /洛洛|Liora|澄澄|Clair|团子|恋人|陪伴/i
    for (const [key, value] of [
      ...Object.entries(APSIS_SHELL_ZH),
      ...Object.entries(APSIS_SHELL_EN),
    ]) {
      expect(value, `persona prose leaked in ${key}`).not.toMatch(forbiddenPersonaTerms)
    }

    // §0.4: Mode menu descriptions stay factual without "不会..." disclaimer fluff
    const modeDescKeys: readonly ApsisShellLocaleKey[] = [
      'chat.memory.desc.write',
      'chat.memory.desc.readonly',
      'chat.memory.desc.incognito',
    ]
    for (const key of modeDescKeys) {
      expect(APSIS_SHELL_ZH[key]).not.toMatch(/不会/)
      expect(APSIS_SHELL_EN[key]).not.toMatch(/\bwill not\b|\bwon't\b/i)
    }

    // Finding #9: incognito copy accurately reflects memory isolation (never claims ephemeral session)
    const misleadingEphemeralTerms = /临时会话|ephemeral session/i
    for (const [key, value] of [
      ...Object.entries(APSIS_SHELL_ZH),
      ...Object.entries(APSIS_SHELL_EN),
    ]) {
      expect(value, `misleading ephemeral wording in ${key}`).not.toMatch(misleadingEphemeralTerms)
    }
    expect(APSIS_SHELL_ZH['chat.memory.desc.incognito']).toBe('此会话不读取也不写入长期记忆')
    expect(APSIS_SHELL_EN['chat.memory.desc.incognito']).toBe(
      'Does not read or write long-term memory',
    )
    expect(APSIS_SHELL_ZH['chat.memory.loading']).toBe('记忆状态加载中…')
    expect(APSIS_SHELL_EN['chat.memory.loading']).toBe('Loading memory mode…')

    const tZh = createShellTranslator('zh')
    const tEn = createShellTranslator('en')
    expect(tZh('chat.recall.header', { count: 3 })).toBe('召回了 3 条记忆')
    expect(tEn('chat.recall.header', { count: 3 })).toBe('Recalled 3 memories')
    expect(tZh('chat.memory.reason.forkReadonly')).toBe('分支会话自动只读保护，不回写主线记忆')
    expect(tEn('chat.memory.reason.forkReadonly')).toBe(
      'Forked session is read-only to protect main-line memory',
    )
  })
})

describe('session ID normalization & lookup (`^s_` strip defense)', () => {
  it('normalizes leading s_ prefix and handles empty/nullish inputs safely', () => {
    expect(normalizeApsisSessionId('s_abc123')).toBe('abc123')
    expect(normalizeApsisSessionId('abc123')).toBe('abc123')
    expect(normalizeApsisSessionId('  s_xyz  ')).toBe('xyz')
    expect(normalizeApsisSessionId('s_s_nested')).toBe('s_nested')
    expect(normalizeApsisSessionId('')).toBe('')
    expect(normalizeApsisSessionId('   ')).toBe('')
    expect(normalizeApsisSessionId(null)).toBe('')
    expect(normalizeApsisSessionId(undefined)).toBe('')
  })

  it('looks up raw key first, then stripped key, then prefixed fallback, while ignoring prototype keys', () => {
    const strippedMap = { sess42: 'from-stripped' }
    expect(lookupBySessionId(strippedMap, 's_sess42')).toBe('from-stripped')
    expect(lookupBySessionId(strippedMap, 'sess42')).toBe('from-stripped')

    const bothMap = { s_sess42: 'from-raw', sess42: 'from-stripped' }
    expect(lookupBySessionId(bothMap, 's_sess42')).toBe('from-raw')

    const prefixedOnlyMap = { s_sess99: 'from-prefixed' }
    expect(lookupBySessionId(prefixedOnlyMap, 'sess99')).toBe('from-prefixed')

    expect(lookupBySessionId(strippedMap, 'toString')).toBeUndefined()
    expect(lookupBySessionId(strippedMap, 'constructor')).toBeUndefined()
    expect(lookupBySessionId(undefined, 's_sess42')).toBeUndefined()
    expect(lookupBySessionId(strippedMap, null)).toBeUndefined()
  })

  it('matches pending-delete session IDs regardless of s_ prefix', () => {
    expect(includesSessionId(['abc', 's_def'], 's_abc')).toBe(true)
    expect(includesSessionId(['abc', 's_def'], 'def')).toBe(true)
    expect(includesSessionId(['abc'], 'ghi')).toBe(false)
    expect(includesSessionId(undefined, 's_abc')).toBe(false)
  })
})

describe('resolveSessionAgentView & cold-session fallback chain', () => {
  const baseAgentsSnapshot: ApsisAgentProfileSnapshotLike = {
    defaultAgentId: 'default-agent',
    activeAgentId: 'active-agent',
    profiles: [
      {
        agentId: 'default-agent',
        displayName: 'Default Agent',
        bio: 'Default bio',
        defaultMode: 'task',
      },
      {
        agentId: 'active-agent',
        displayName: 'Active Agent',
        avatar: '/avatars/active.png',
        accentColor: 'var(--apsis-warm)',
        bio: 'Active bio',
        defaultMode: 'chat',
      },
      {
        agentId: 'session-agent',
        displayName: 'Session Agent',
        bio: 'Bound session agent',
        defaultMode: 'chat',
      },
    ],
    sessions: {
      live1: {
        sessionId: 'live1',
        agentId: 'session-agent',
        presetId: 'apsis-task',
        modeKind: 'task',
        locked: true,
        planModeActive: true,
        handoffFromSessionId: 'chat0',
        handoffSummary: 'Carry over context',
      },
    },
  }

  it('resolves live foreground sessions across s_ prefix mismatch with handoff provenance', () => {
    const view = resolveSessionAgentView({
      sessionId: 's_live1',
      sessionBlank: true,
      agentsSnapshot: baseAgentsSnapshot,
    })

    expect(view).toMatchObject({
      sessionId: 'live1',
      agentId: 'session-agent',
      displayName: 'Session Agent',
      presetId: 'apsis-task',
      modeKind: 'task',
      locked: true,
      planModeActive: true,
      handoffFromSessionId: 'chat0',
      handoffSummary: 'Carry over context',
      isColdFallback: false,
      profileFound: true,
    })
  })

  it('follows the 4-level cold-session fallback chain (sessions -> memory.sessionAgents -> activeAgentId -> defaultAgentId)', () => {
    const memorySnapshot: ApsisMemorySnapshotLike = {
      defaultAgentId: 'mem-default',
      sessionAgents: { coldMem: 'session-agent' },
    }

    // Level 2: memory.sessionAgents[sid]
    const fromMem = resolveSessionAgentView({
      sessionId: 's_coldMem',
      sessionBlank: false,
      presetProjection: 'apsis-chat',
      agentsSnapshot: baseAgentsSnapshot,
      memorySnapshot,
    })
    expect(fromMem.agentId).toBe('session-agent')
    expect(fromMem.displayName).toBe('Session Agent')
    expect(fromMem.modeKind).toBe('chat')
    expect(fromMem.presetId).toBe('apsis-chat')
    expect(fromMem.locked).toBe(true)
    expect(fromMem.isColdFallback).toBe(true)

    // Level 3: agents.activeAgentId
    const fromActive = resolveSessionAgentView({
      sessionId: 's_unseen',
      sessionBlank: true,
      agentsSnapshot: baseAgentsSnapshot,
      memorySnapshot,
    })
    expect(fromActive.agentId).toBe('active-agent')
    expect(fromActive.displayName).toBe('Active Agent')
    expect(fromActive.avatar).toBe('/avatars/active.png')
    expect(fromActive.modeKind).toBe('chat')
    expect(fromActive.locked).toBe(false)

    // Level 4: agents.defaultAgentId when activeAgentId is empty
    const fromDefault = resolveSessionAgentView({
      sessionId: 's_unseen',
      sessionBlank: true,
      agentsSnapshot: { ...baseAgentsSnapshot, activeAgentId: '' },
      memorySnapshot,
    })
    expect(fromDefault.agentId).toBe('default-agent')
    expect(fromDefault.modeKind).toBe('task')

    // Graceful degradation when agent-profile snapshot is unavailable
    const fromMemoryDefault = resolveSessionAgentView({
      sessionId: 's_unseen',
      sessionBlank: true,
      presetProjection: 'apsis-creator',
      agentsSnapshot: null,
      memorySnapshot,
    })
    expect(fromMemoryDefault.agentId).toBe('mem-default')
    expect(fromMemoryDefault.displayName).toBe('mem-default')
    expect(fromMemoryDefault.modeKind).toBe('creator')
    expect(fromMemoryDefault.profileFound).toBe(false)

    // Total degradation when both snapshots are missing
    const empty = resolveSessionAgentView({ sessionId: 's_none', sessionBlank: false })
    expect(empty.agentId).toBeNull()
    expect(empty.displayName).toBeNull()
    expect(empty.locked).toBe(true)
  })

  it('classifies preset IDs consistently with @apsis-ai/agent-profile', () => {
    expect(classifyApsisPresetModeKind('apsis-chat')).toBe('chat')
    expect(classifyApsisPresetModeKind('apsis-task')).toBe('task')
    expect(classifyApsisPresetModeKind('apsis-creator')).toBe('creator')
    expect(classifyApsisPresetModeKind('apsis')).toBe('legacy')
    expect(classifyApsisPresetModeKind('standard')).toBe('legacy')
    expect(classifyApsisPresetModeKind('my-custom-preset')).toBe('custom')
    expect(classifyApsisPresetModeKind(null)).toBe('task')
  })
})

describe('resolveSessionMemoryView & 409 lock detection', () => {
  it('renders default write mode as ghost and readonly/incognito/fork/pendingDelete as pill', () => {
    const memSnap: ApsisMemorySnapshotLike = {
      sessionModes: {
        s1: 'write',
        s2: 'readonly',
        s3: 'incognito',
        s4: 'readonly',
        s5: 'write',
      },
      sessionModeReasons: {
        s2: 'user',
        s4: 'fork_readonly',
      },
      pendingDeleteSessionIds: ['s5'],
    }

    // Blank write session -> ghost & switchable
    expect(
      resolveSessionMemoryView({
        sessionId: 's_s1',
        sessionBlank: true,
        memorySnapshot: memSnap,
      }),
    ).toEqual({
      sessionId: 's1',
      availability: 'ready',
      mode: 'write',
      isPendingDelete: false,
      isForkReadonly: false,
      locked: false,
      canSwitch: true,
      displayVariant: 'ghost',
    })

    // Started write session -> still ghost, but locked
    expect(
      resolveSessionMemoryView({
        sessionId: 's_s1',
        sessionBlank: false,
        memorySnapshot: memSnap,
      }),
    ).toMatchObject({
      mode: 'write',
      locked: true,
      canSwitch: false,
      displayVariant: 'ghost',
    })

    // Blank readonly session -> pill & switchable
    expect(
      resolveSessionMemoryView({
        sessionId: 's_s2',
        sessionBlank: true,
        memorySnapshot: memSnap,
      }),
    ).toMatchObject({
      mode: 'readonly',
      reason: 'user',
      locked: false,
      canSwitch: true,
      displayVariant: 'pill',
    })

    // Incognito locked by agentLocked -> pill & locked
    expect(
      resolveSessionMemoryView({
        sessionId: 's_s3',
        sessionBlank: true,
        agentLocked: true,
        memorySnapshot: memSnap,
      }),
    ).toMatchObject({
      mode: 'incognito',
      locked: true,
      canSwitch: false,
      displayVariant: 'pill',
    })

    // Forked session -> always locked pill even when blank
    expect(
      resolveSessionMemoryView({
        sessionId: 's_s4',
        sessionBlank: true,
        memorySnapshot: memSnap,
      }),
    ).toMatchObject({
      mode: 'readonly',
      reason: 'fork_readonly',
      isForkReadonly: true,
      locked: true,
      canSwitch: false,
      displayVariant: 'pill',
    })

    // Pending-delete overrides write -> readonly pill & locked
    expect(
      resolveSessionMemoryView({
        sessionId: 's_s5',
        sessionBlank: true,
        memorySnapshot: memSnap,
      }),
    ).toMatchObject({
      mode: 'readonly',
      reason: 'pending_delete',
      isPendingDelete: true,
      locked: true,
      canSwitch: false,
      displayVariant: 'pill',
    })

    // Fork reason without explicit sessionModes entry still resolves readonly + pill
    expect(
      resolveSessionMemoryView({
        sessionId: 's_fork_only_reason',
        sessionBlank: true,
        memorySnapshot: {
          sessionModeReasons: { fork_only_reason: 'fork_readonly' },
        },
      }),
    ).toMatchObject({
      availability: 'ready',
      mode: 'readonly',
      reason: 'fork_readonly',
      isForkReadonly: true,
      locked: true,
      canSwitch: false,
      displayVariant: 'pill',
    })
  })

  it('distinguishes unavailable and loading availability states without falsely allowing switches (#3)', () => {
    expect(
      resolveSessionMemoryView({
        sessionId: 's_new',
        sessionBlank: true,
        hasMemoryClient: false,
        memorySnapshot: { sessionModes: { new: 'incognito' } },
      }),
    ).toEqual({
      sessionId: 'new',
      availability: 'unavailable',
      mode: 'write',
      isPendingDelete: false,
      isForkReadonly: false,
      locked: true,
      canSwitch: false,
      displayVariant: 'ghost',
    })

    expect(
      resolveSessionMemoryView({
        sessionId: 's_loading',
        sessionBlank: true,
        memorySnapshot: null,
      }),
    ).toEqual({
      sessionId: 'loading',
      availability: 'loading',
      mode: 'write',
      isPendingDelete: false,
      isForkReadonly: false,
      locked: true,
      canSwitch: false,
      displayVariant: 'ghost',
    })

    expect(
      resolveSessionMemoryView({
        sessionId: 's_loading_undef',
        sessionBlank: true,
        hasMemoryClient: true,
      }),
    ).toMatchObject({
      availability: 'loading',
      locked: true,
      canSwitch: false,
    })

    expect(
      resolveSessionMemoryView({
        sessionId: 's_ready',
        sessionBlank: true,
        hasMemoryClient: true,
        memorySnapshot: {},
      }),
    ).toMatchObject({
      availability: 'ready',
      mode: 'write',
      locked: false,
      canSwitch: true,
      displayVariant: 'ghost',
    })
  })

  it('keeps pending-delete incognito sessions in incognito mode while downgrading write to readonly (#4)', () => {
    const snap: ApsisMemorySnapshotLike = {
      sessionModes: {
        del_write: 'write',
        del_readonly: 'readonly',
        del_incognito: 'incognito',
      },
      pendingDeleteSessionIds: ['del_write', 'del_readonly', 'del_incognito', 'del_default'],
    }

    expect(
      resolveSessionMemoryView({
        sessionId: 's_del_incognito',
        sessionBlank: true,
        memorySnapshot: snap,
      }),
    ).toEqual({
      sessionId: 'del_incognito',
      availability: 'ready',
      mode: 'incognito',
      reason: 'pending_delete',
      isPendingDelete: true,
      isForkReadonly: false,
      locked: true,
      canSwitch: false,
      displayVariant: 'pill',
    })

    expect(
      resolveSessionMemoryView({
        sessionId: 's_del_write',
        sessionBlank: true,
        memorySnapshot: snap,
      }),
    ).toMatchObject({
      availability: 'ready',
      mode: 'readonly',
      reason: 'pending_delete',
      isPendingDelete: true,
      locked: true,
      canSwitch: false,
      displayVariant: 'pill',
    })

    expect(
      resolveSessionMemoryView({
        sessionId: 's_del_default',
        sessionBlank: true,
        memorySnapshot: snap,
      }),
    ).toMatchObject({
      availability: 'ready',
      mode: 'readonly',
      reason: 'pending_delete',
      isPendingDelete: true,
      locked: true,
      canSwitch: false,
      displayVariant: 'pill',
    })
  })

  it('coordinates in-flight session memory switches and persisted lock errors across slots (#2)', async () => {
    resetSessionMemorySyncForTest()
    try {
      let notifications = 0
      const unsub = subscribeSessionMemorySync(() => {
        notifications += 1
      })

      // Nullish / empty session IDs safely no-op
      expect(hasPendingSessionMemorySwitch(null)).toBe(false)
      expect(getSessionMemoryError(undefined)).toBeNull()
      await waitForSessionMemorySwitch('')
      setSessionMemoryError('', { messageKey: 'chat.memory.switchError' })
      expect(notifications).toBe(0)

      // Track in-flight switch and normalize `s_` prefix
      let resolveFirst!: () => void
      const firstPromise = new Promise<void>(resolve => {
        resolveFirst = resolve
      })
      beginSessionMemorySwitch('s_race1', firstPromise)
      expect(hasPendingSessionMemorySwitch('race1')).toBe(true)
      expect(hasPendingSessionMemorySwitch('s_race1')).toBe(true)
      expect(notifications).toBe(1)

      // Superseding switch B before A settles: A settling early must NOT clear B
      let rejectSecond!: (reason?: unknown) => void
      const secondPromise = new Promise<void>((_resolve, reject) => {
        rejectSecond = reject
      })
      const callerObserved = secondPromise.catch(() => 'caught')
      beginSessionMemorySwitch('race1', secondPromise)
      expect(notifications).toBe(2)

      let waitDone = false
      const waitPromise = waitForSessionMemorySwitch('s_race1').then(() => {
        waitDone = true
      })

      resolveFirst()
      await Promise.resolve()
      await Promise.resolve()
      expect(hasPendingSessionMemorySwitch('race1')).toBe(true)
      expect(waitDone).toBe(false)

      rejectSecond(Object.assign(new Error('HTTP 409'), { code: 'APSIS_MEMORY_SESSION_MODE_LOCKED' }))
      await callerObserved
      await waitPromise
      expect(waitDone).toBe(true)
      expect(hasPendingSessionMemorySwitch('race1')).toBe(false)

      // Persisted 409 lock error survives across s_ prefix variants until cleared
      setSessionMemoryError('s_race1', {
        code: 'APSIS_MEMORY_SESSION_MODE_LOCKED',
        messageKey: 'chat.memory.switchLockedError',
      })
      const persisted = getSessionMemoryError('race1')
      expect(persisted).toMatchObject({
        code: 'APSIS_MEMORY_SESSION_MODE_LOCKED',
        messageKey: 'chat.memory.switchLockedError',
      })
      expect(typeof persisted?.timestamp).toBe('number')
      expect(getSessionMemoryError('other_session')).toBeNull()

      const beforeClear = notifications
      setSessionMemoryError('race1', null)
      expect(getSessionMemoryError('s_race1')).toBeNull()
      expect(notifications).toBe(beforeClear + 1)

      // Clearing an already-null session error does not spuriously emit
      setSessionMemoryError('race1', null)
      expect(notifications).toBe(beforeClear + 1)

      // Reset clears active state and prevents stale promise token collisions
      let resolveStale!: () => void
      const stalePromise = new Promise<void>(resolve => {
        resolveStale = resolve
      })
      beginSessionMemorySwitch('reuse1', stalePromise)
      resetSessionMemorySyncForTest()
      expect(hasPendingSessionMemorySwitch('reuse1')).toBe(false)

      let resolveFresh!: () => void
      const freshPromise = new Promise<void>(resolve => {
        resolveFresh = resolve
      })
      beginSessionMemorySwitch('reuse1', freshPromise)
      resolveStale()
      await Promise.resolve()
      await Promise.resolve()
      expect(hasPendingSessionMemorySwitch('reuse1')).toBe(true)
      resolveFresh()
      await waitForSessionMemorySwitch('reuse1')
      expect(hasPendingSessionMemorySwitch('reuse1')).toBe(false)

      unsub()
    } finally {
      resetSessionMemorySyncForTest()
    }
  })

  it('detects 409 / APSIS_MEMORY_SESSION_MODE_LOCKED errors accurately without false positives', () => {
    const codedErr = Object.assign(new Error('locked'), {
      code: 'APSIS_MEMORY_SESSION_MODE_LOCKED',
    })
    expect(isMemorySessionModeLockedError(codedErr)).toBe(true)
    expect(isMemorySessionModeLockedError({ status: 409 })).toBe(true)
    expect(isMemorySessionModeLockedError({ statusCode: 409 })).toBe(true)
    expect(isMemorySessionModeLockedError(new Error('HTTP 409 calling set_session_mode'))).toBe(true)
    expect(isMemorySessionModeLockedError({ response: { status: 409 } })).toBe(true)
    expect(isMemorySessionModeLockedError({ cause: codedErr })).toBe(true)
    expect(isMemorySessionModeLockedError('APSIS_MEMORY_SESSION_MODE_LOCKED')).toBe(true)

    // Explicit non-lock 409 conflict must not be misclassified as mode lock
    expect(
      isMemorySessionModeLockedError({ statusCode: 409, code: 'APSIS_MEMORY_CONFLICT' }),
    ).toBe(false)
    expect(isMemorySessionModeLockedError(new Error('HTTP 500 Internal Server Error'))).toBe(false)
    expect(isMemorySessionModeLockedError(null)).toBe(false)

    // Cyclic object guard
    const cyclic: Record<string, unknown> = { status: 500 }
    cyclic.cause = cyclic
    expect(isMemorySessionModeLockedError(cyclic)).toBe(false)
  })
})

describe('resolveWebStatusView & resolveBackgroundActivityView', () => {
  it('maps web-providers snapshots into ready / degraded / unconfigured / disabled states', () => {
    expect(resolveWebStatusView(null)).toMatchObject({
      status: 'unconfigured',
      hasSnapshot: false,
      readyCount: 0,
    })

    const readySnap: ApsisWebProvidersSnapshotLike = {
      enableWebSearch: true,
      fetchHealthy: true,
      currentRoute: {
        resolvedProviderId: 'tavily',
        kind: 'third-party',
        reason: 'Configured fallback provider',
      },
      providers: [
        { id: 'tavily', enabled: true, configured: true, ready: true },
        { id: 'brave', enabled: true, configured: false, ready: false },
      ],
    }
    expect(resolveWebStatusView(readySnap)).toMatchObject({
      status: 'ready',
      resolvedProviderId: 'tavily',
      readyCount: 1,
      readyProviderIds: ['tavily'],
      totalProviders: 2,
      hasSnapshot: true,
    })

    expect(resolveWebStatusView({ ...readySnap, fetchHealthy: false }).status).toBe('degraded')
    expect(resolveWebStatusView({ ...readySnap, enableWebSearch: false }).status).toBe('disabled')
    expect(
      resolveWebStatusView({
        ...readySnap,
        currentRoute: { resolvedProviderId: null, kind: 'unconfigured', reason: 'No key' },
      }).status,
    ).toBe('unconfigured')
  })

  it('extracts scheduler counts, yielding state, and dreaming progress cleanly', () => {
    const infraSnap: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        foregroundBusy: false,
        yieldCooldownActive: false,
        runningTasks: [{ id: 't1', kind: 'memory:index', label: 'Index updates' }],
        queuedTasks: [{ id: 't2', kind: 'memory:embed', label: 'Embed batch' }],
      },
    }
    const memSnap: ApsisMemorySnapshotLike = {
      defaultAgentId: 'alpha',
      agents: {
        alpha: {
          dreaming: {
            state: 'running',
            progress: { done: 2, total: 5, phase: 'consolidate' },
          },
        },
      },
    }

    expect(resolveBackgroundActivityView(infraSnap, memSnap, 'alpha')).toMatchObject({
      state: 'dreaming',
      isActive: true,
      runningCount: 1,
      queuedCount: 1,
      totalPendingCount: 2,
      dreamingState: 'running',
      dreamingProgress: { done: 2, total: 5, phase: 'consolidate' },
      runningTaskLabels: ['Index updates'],
    })

    expect(resolveBackgroundActivityView(infraSnap, null)).toMatchObject({
      state: 'running',
      isActive: true,
      runningCount: 1,
      queuedCount: 1,
      dreamingState: 'idle',
    })

    const yieldingInfra: ApsisCoreInfraSnapshotLike = {
      scheduler: {
        foregroundBusy: true,
        yieldCooldownActive: false,
        runningTasks: [],
        queuedTasks: [{ id: 't3', kind: 'dreaming' }],
      },
    }
    expect(resolveBackgroundActivityView(yieldingInfra, null)).toMatchObject({
      state: 'yielding',
      isActive: true,
      foregroundBusy: true,
      queuedCount: 1,
    })

    expect(resolveBackgroundActivityView(null, null)).toMatchObject({
      state: 'idle',
      isActive: false,
      runningCount: 0,
      queuedCount: 0,
      hasSnapshot: false,
    })
  })
})

describe('readApsisClients & React store hooks', () => {
  it('safely extracts valid Apsis services and ignores missing or malformed ones', () => {
    const coreStore = createMockObservable<ApsisCoreInfraSnapshotLike | null>(null)
    const memStore = createMockObservable<ApsisMemorySnapshotLike | null>({
      defaultAgentId: 'main',
      sessionModes: { a1: 'incognito' },
    })

    const clients = readApsisClients({
      get(serviceName) {
        if (serviceName === 'apsisCoreInfraClient') return { store: coreStore }
        if (serviceName === 'apsisMemoryClient') return { store: memStore }
        if (serviceName === 'apsisAgentProfileClient') return { invalid: true }
        if (serviceName === 'apsisWebProvidersClient') throw new Error('boom')
        return undefined
      },
    })

    expect(clients.coreInfra?.store).toBe(coreStore)
    expect(clients.memory?.store).toBe(memStore)
    expect(clients.agentProfile).toBeUndefined()
    expect(clients.webProviders).toBeUndefined()
    expect(readApsisClients(null)).toEqual({})
  })

  it('renders cleanly via useApsisStore, useApsisStoreSlice, and createApsisStoreHooks (including disabled plugins)', () => {
    const memStore = createMockObservable<ApsisMemorySnapshotLike | null>({
      sessionModes: { s1: 'readonly' },
    })
    const hooks = createApsisStoreHooks({ memory: { store: memStore } })

    function Probe() {
      const raw = useApsisStore(memStore)
      const mode = useApsisStoreSlice(memStore, snap => snap?.sessionModes?.s1 ?? 'write')
      const viaFactory = hooks.useMemory(
        snap => resolveSessionMemoryView({ sessionId: 's_s1', sessionBlank: true, memorySnapshot: snap }),
        shallowEqualRecord,
      )
      const disabledAgents = hooks.useAgents()
      return createElement(
        'div',
        null,
        `${raw?.sessionModes?.s1 ?? 'none'}|${mode}|${viaFactory.displayVariant}|${String(disabledAgents)}`,
      )
    }

    const html = renderToStaticMarkup(createElement(Probe))
    expect(html).toBe('<div>readonly|readonly|pill|null</div>')

    expect(shallowEqualRecord({ a: 1, b: 'x' }, { a: 1, b: 'x' })).toBe(true)
    expect(shallowEqualRecord({ a: 1, b: 'x' }, { a: 1, b: 'y' })).toBe(false)
    expect(shallowEqualRecord({ a: 1 }, { a: 1, b: 2 } as unknown as { a: number })).toBe(false)
  })
})

describe('process-model: step classification, two-stage folding & summaries', () => {
  it('classifies reasoning, web search/fetch, and generic tools into orb states', () => {
    expect(classifyProcessStep('reasoning')).toMatchObject({
      category: 'thinking',
      orbState: 'solving',
      runningLabelKey: 'chat.process.step.thinkingRunning',
      settledLabelKey: 'chat.process.step.thinkingDone',
    })
    expect(classifyProcessStep('tool-call', 'web_search')).toMatchObject({
      category: 'search',
      orbState: 'searching',
      settledLabelKey: 'chat.process.step.search',
    })
    expect(classifyProcessStep('tool-call', 'web_fetch')).toMatchObject({
      category: 'search',
      orbState: 'searching',
      settledLabelKey: 'chat.process.step.fetch',
    })
    expect(classifyProcessStep('tool-call', 'read_file')).toMatchObject({
      category: 'tool',
      orbState: 'working',
      settledLabelKey: 'chat.process.step.readFile',
    })
    expect(classifyProcessStep('tool-call', 'run_command')).toMatchObject({
      category: 'tool',
      orbState: 'working',
      settledLabelKey: 'chat.process.step.runCommand',
    })
    expect(classifyProcessStep('tool-call', 'custom_sql_query')).toMatchObject({
      category: 'tool',
      orbState: 'working',
      settledLabelKey: 'chat.process.step.tool',
    })
  })

  it('implements Stage 1 live-list -> Stage 2 auto-collapsed summary -> manual expanded timeline', () => {
    expect(
      resolveProcessPresentation({ running: false, hasAnswerStarted: false, stepCount: 0 }),
    ).toMatchObject({ mode: 'hidden', stage: 0, showActiveOrb: false })

    // Stage 1: running & no answer started yet
    expect(
      resolveProcessPresentation({ running: true, hasAnswerStarted: false, stepCount: 3 }),
    ).toEqual({
      mode: 'live-list',
      stage: 1,
      showSummaryLine: false,
      showLiveRows: true,
      showTimeline: false,
      showActiveOrb: true,
      canToggleSummary: false,
    })

    // Stage 2: final answer starts streaming -> auto-collapse, orb yields to border-beam
    expect(
      resolveProcessPresentation({ running: true, hasAnswerStarted: true, stepCount: 3 }),
    ).toEqual({
      mode: 'collapsed-summary',
      stage: 2,
      showSummaryLine: true,
      showLiveRows: false,
      showTimeline: false,
      showActiveOrb: false,
      canToggleSummary: true,
    })

    // Stage 2: settled turn -> auto-collapsed
    expect(
      resolveProcessPresentation({ running: false, hasAnswerStarted: true, stepCount: 2 }),
    ).toMatchObject({ mode: 'collapsed-summary', stage: 2, showTimeline: false })

    // Stage 2: user explicitly expanded -> expanded-timeline
    expect(
      resolveProcessPresentation({
        running: false,
        hasAnswerStarted: true,
        userExpandedOverride: true,
        stepCount: 2,
      }),
    ).toEqual({
      mode: 'expanded-timeline',
      stage: 2,
      showSummaryLine: true,
      showLiveRows: false,
      showTimeline: true,
      showActiveOrb: false,
      canToggleSummary: true,
    })

    const s0 = new Set<string>()
    const s1 = toggleExpandedStepId(s0, 'step-1')
    expect(s0.has('step-1')).toBe(false)
    expect(s1.has('step-1')).toBe(true)
    expect(toggleExpandedStepId(s1, 'step-1').has('step-1')).toBe(false)
  })

  it('formats durations and builds bilingual neutral summaries', () => {
    expect(formatProcessDuration(0, 'zh')).toBe('0 秒')
    expect(formatProcessDuration(0, 'en')).toBe('0s')
    expect(formatProcessDuration(-50, 'en')).toBe('0s')
    expect(formatProcessDuration(Number.NaN, 'zh')).toBe('0 秒')
    expect(formatProcessDuration(450, 'zh')).toBe('<1 秒')
    expect(formatProcessDuration(450, 'en')).toBe('<1s')
    expect(formatProcessDuration(18_000, 'zh')).toBe('18 秒')
    expect(formatProcessDuration(18_000, 'en')).toBe('18s')
    expect(formatProcessDuration(59_800, 'zh')).toBe('1 分钟')
    expect(formatProcessDuration(59_800, 'en')).toBe('1m')
    expect(formatProcessDuration(75_000, 'zh')).toBe('1 分 15 秒')
    expect(formatProcessDuration(75_000, 'en')).toBe('1m 15s')
    expect(formatProcessDuration(3_720_000, 'zh')).toBe('1 小时 2 分')
    expect(formatProcessDuration(3_720_000, 'en')).toBe('1h 2m')

    const mixedSteps = [
      { kind: 'reasoning' },
      { kind: 'tool-call', toolName: 'read_file' },
      { kind: 'tool-call', toolName: 'web_search' },
    ]
    expect(buildProcessSummary({ steps: mixedSteps, durationMs: 18_000, lang: 'zh' })).toBe(
      '已完成 3 步 · 用时 18 秒',
    )
    expect(buildProcessSummary({ steps: mixedSteps, durationMs: 18_000, lang: 'en' })).toBe(
      'Completed 3 steps · 18s',
    )
    expect(buildProcessSummary({ steps: 1, durationMs: 4_000, lang: 'en' })).toBe(
      'Completed 1 step · 4s',
    )
    expect(buildProcessSummary({ steps: mixedSteps, lang: 'zh' })).toBe('已执行 3 步')
    expect(buildProcessSummary({ steps: [{ kind: 'reasoning' }], durationMs: 6_000, lang: 'zh' })).toBe(
      '已思考 6 秒',
    )
    expect(buildProcessSummary({ steps: [{ kind: 'reasoning' }], durationMs: 6_000, lang: 'en' })).toBe(
      'Thought for 6s',
    )
    expect(buildProcessSummary({ steps: [{ kind: 'reasoning' }], lang: 'en' })).toBe(
      'Finished thinking',
    )
    expect(buildProcessSummary({ steps: mixedSteps, outcome: 'stopped', lang: 'zh' })).toBe('已中止')
    expect(buildProcessSummary({ steps: mixedSteps, outcome: 'failed', lang: 'en' })).toBe(
      'Execution failed',
    )
  })
})

describe('parseMemoryRecallSource & content preview extraction', () => {
  it('parses valid apsis:memory-recall sources with items, references, omission and truncation', () => {
    const parsed = parseMemoryRecallSource({
      kind: 'apsis:memory-recall',
      form: 'recall',
      agentId: 'main',
      visibleTo: 'main',
      itemIds: ['m_001', 'm_002'],
      items: [
        {
          itemId: 'm_001',
          sinceDate: '2026-11-20',
          sourceKind: 'session',
          category: 'facts_and_prefs',
        },
        {
          itemId: 'm_002',
          sinceDate: '2026-11-25',
          sourceKind: 'manual',
          category: 'shared_facts',
        },
        // Duplicate itemId should be deduplicated
        {
          itemId: 'm_001',
          sinceDate: '2026-11-20',
          sourceKind: 'session',
          category: 'facts_and_prefs',
        },
      ],
      references: [
        {
          label: 'Long-Term Memory (2)',
          retainedMessages: 2,
          omittedMessages: 4,
          truncated: true,
        },
      ],
    })

    expect(parsed).toEqual({
      kind: 'apsis:memory-recall',
      form: 'recall',
      agentId: 'main',
      visibleTo: 'main',
      itemIds: ['m_001', 'm_002'],
      items: [
        {
          itemId: 'm_001',
          sinceDate: '2026-11-20',
          sourceKind: 'session',
          category: 'facts_and_prefs',
          categoryExplicit: true,
        },
        {
          itemId: 'm_002',
          sinceDate: '2026-11-25',
          sourceKind: 'manual',
          category: 'shared_facts',
          categoryExplicit: true,
        },
      ],
      references: [
        {
          label: 'Long-Term Memory (2)',
          retainedMessages: 2,
          omittedMessages: 4,
          truncated: true,
        },
      ],
      totalCount: 2,
      retainedMessages: 2,
      omittedMessages: 4,
      truncated: true,
      timedOut: false,
    })
  })

  it('recognizes timeout recall notices and returns null for non-recall or corrupt sources', () => {
    const timedOut = parseMemoryRecallSource({
      kind: 'apsis:memory-recall',
      form: 'recall',
      agentId: 'main',
      itemIds: [],
      items: [],
      references: [
        {
          label: 'Long-Term Memory (timeout)',
          retainedMessages: 0,
          omittedMessages: 0,
          truncated: true,
        },
      ],
    })
    expect(timedOut).toMatchObject({
      timedOut: true,
      truncated: true,
      totalCount: 0,
      items: [],
    })

    expect(parseMemoryRecallSource({ kind: 'instructions', form: 'instructions' })).toBeNull()
    expect(parseMemoryRecallSource({ kind: 'apsis:memory-recall', form: 'notice' })).toBeNull()
    expect(parseMemoryRecallSource({ kind: 'apsis:memory-recall', items: [], references: [] })).toBeNull()
    expect(parseMemoryRecallSource(null)).toBeNull()
    expect(parseMemoryRecallSource('apsis:memory-recall')).toBeNull()
  })

  it('extracts item previews from recall message text content blocks', () => {
    const previews = extractRecallPreviewsFromContent([
      {
        type: 'text',
        text: [
          '<apsis-memory-recall>',
          '- [m_001 · since:2026-11-20] Prefers Nord dark canvas with subtle glass borders.',
          '- [m_002 · since:2026-11-25] Workspace repo lives under D:/workspace.',
          '</apsis-memory-recall>',
        ].join('\n'),
      },
      { type: 'image', url: 'ignored' },
    ])

    expect(previews.get('m_001')).toBe('Prefers Nord dark canvas with subtle glass borders.')
    expect(previews.get('m_002')).toBe('Workspace repo lives under D:/workspace.')
    expect(previews.size).toBe(2)
  })
})
