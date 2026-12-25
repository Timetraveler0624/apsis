import { Context } from '@deepseek-ai/cordis'
import {
  buildSessionHeader,
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  SessionLogOffset,
  type SessionEvent,
  type SessionHeader,
  type SessionHeaderMeta,
  type SessionId,
  type SessionMessageProjection,
  type SessionSeedEventState,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionData } from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore, {
  Session,
  appendPluginRecord,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'

export {
  ArraySessionData,
  MemorySessionDataService,
  PersistedSessionDataService,
  Session,
  SessionStore,
  appendPluginRecord,
  pluginRecordOf,
}

let sharedMemoryDataService: MemorySessionDataService | undefined

function getSharedMemorySessionDataService(): MemorySessionDataService {
  if (!sharedMemoryDataService) {
    const serviceCtx = new Context()
    sharedMemoryDataService = new MemorySessionDataService(serviceCtx)
  }
  return sharedMemoryDataService
}

export function makeMockSessionHeader(
  id: SessionId,
  overrides: Partial<SessionHeader> = {},
): SessionHeader {
  const base = buildSessionHeader(id, {
    cwd: overrides.cwd,
    origin: overrides.origin,
    parentSession: overrides.parentSession,
    delegationDepth: overrides.delegationDepth,
    isSeeded: overrides.isSeeded,
    agentPreset: overrides.agentPreset,
  })
  return {
    ...base,
    ...overrides,
    version: overrides.version ?? SESSION_FORMAT_VERSION,
    id: overrides.id ?? id,
    createdAt: overrides.createdAt ?? base.createdAt,
  } as SessionHeader
}

export function createTestSession(
  id: SessionId,
  seed?: readonly SessionEvent[],
  header?: Partial<SessionHeader>,
  inheritedEventCount?: SessionLogOffset,
  projections?: readonly SessionMessageProjection[],
): Session {
  const service = getSharedMemorySessionDataService()
  const resolvedHeader = header ? makeMockSessionHeader(id, header) : buildSessionHeader(id, undefined)
  const log = checkSessionLog(id, resolvedHeader, seed, inheritedEventCount, 'snapshot')
  const data = new ArraySessionData(log, service)
  return Session.fromData(data, {
    mode: 'create',
    ...(projections ? { projections } : {}),
  })
}

export function restoreTestSession(
  id: SessionId,
  events: readonly SessionEvent[],
  header: Partial<SessionHeader>,
  inheritedEventCount?: SessionLogOffset,
  projections?: readonly SessionMessageProjection[],
  eventState: SessionSeedEventState = 'snapshot',
): Session {
  const service = getSharedMemorySessionDataService()
  const resolvedHeader = makeMockSessionHeader(id, header)
  const log = checkSessionLog(id, resolvedHeader, events, inheritedEventCount, eventState)
  const data = new ArraySessionData(log, service)
  return Session.fromData(data, {
    mode: 'restore',
    ...(projections ? { projections } : {}),
  })
}

export interface CreateStoreSessionOptions {
  readonly seed?: readonly SessionEvent[]
  readonly meta?: SessionHeaderMeta
  readonly inheritedEventCount?: SessionLogOffset
  readonly cwd?: string
}

export async function createStoreSession(
  ctx: Context,
  id: SessionId,
  options: CreateStoreSessionOptions = {},
): Promise<Session> {
  const store = ctx.get('sessions') as
    | (SessionStore & {
        prepare(data: SessionData, opts: { mode: 'create' | 'restore' }): Session
        enter(session: Session): () => void
        announce(session: Session): void
      })
    | undefined
  if (!store) {
    throw new Error('createStoreSession requires ctx.sessions to be mounted')
  }
  const meta: SessionHeaderMeta | undefined =
    options.meta ?? (options.cwd !== undefined ? { cwd: options.cwd } : undefined)
  const header = buildSessionHeader(id, meta)
  const sessionDataSvc = ctx.get('sessionData')
  let data: SessionData
  if (sessionDataSvc) {
    data = await sessionDataSvc.create(header, {
      ...(options.seed !== undefined ? { seed: options.seed } : {}),
      ...(options.inheritedEventCount !== undefined
        ? { inheritedEventCount: options.inheritedEventCount }
        : {}),
    })
  } else {
    const service = getSharedMemorySessionDataService()
    const log = checkSessionLog(id, header, options.seed, options.inheritedEventCount, 'snapshot')
    data = new ArraySessionData(log, service)
  }

  let detach: (() => void) | undefined
  try {
    const session = store.prepare(data, { mode: 'create' })
    await data.flush()
    detach = store.enter(session)
    store.announce(session)
    ctx.effect(() => async () => {
      await data.close().catch(() => {})
      detach?.()
    })
    return session
  } catch (err) {
    detach?.()
    await data.close().catch(() => {})
    throw err
  }
}

export const ZERO_OFFSET = SessionLogOffset(0)
