import { Context } from '@deepseek-ai/cordis'
import {
  buildSessionHeader,
  checkSessionLog,
  SESSION_FORMAT_VERSION,
  type SessionEvent,
  type SessionHeader,
  type SessionHeaderMeta,
  type SessionId,
  type SessionLogOffset,
  type SessionMessageProjection,
  type SessionSeedEventState,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionData } from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore, {
  Session,
  appendPluginRecord,
  foldSurface,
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
  foldSurface,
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

function normalizeHeader(id: SessionId, header?: Partial<SessionHeader>): SessionHeader {
  if (!header) {
    return buildSessionHeader(id, undefined)
  }
  if (
    typeof header.version === 'number' &&
    typeof header.id === 'string' &&
    typeof header.createdAt === 'number' &&
    typeof header.origin === 'string' &&
    typeof header.isSeeded === 'boolean' &&
    typeof header.delegationDepth === 'number'
  ) {
    return header as SessionHeader
  }
  const base = buildSessionHeader(id, {
    cwd: header.cwd,
    origin: header.origin,
    parentSession: header.parentSession,
    delegationDepth: header.delegationDepth,
    isSeeded: header.isSeeded,
    agentPreset: header.agentPreset,
  })
  return {
    ...base,
    ...header,
    version: header.version ?? SESSION_FORMAT_VERSION,
    id: header.id ?? id,
    createdAt: header.createdAt ?? base.createdAt,
  } as SessionHeader
}

/**
 * Synchronous drop-in replacement for legacy `Session.create(...)` in unit tests,
 * backed by `MemorySessionDataService` + `ArraySessionData` + `Session.fromData`.
 */
export function createTestSession(
  id: SessionId,
  seed?: readonly SessionEvent[],
  header?: Partial<SessionHeader>,
  inheritedEventCount?: SessionLogOffset,
  projections?: readonly SessionMessageProjection[],
): Session {
  const service = getSharedMemorySessionDataService()
  const resolvedHeader = normalizeHeader(id, header)
  const log = checkSessionLog(id, resolvedHeader, seed, inheritedEventCount, 'snapshot')
  const data = new ArraySessionData(log, service)
  return Session.fromData(data, {
    mode: 'create',
    ...(projections ? { projections } : {}),
  })
}

/**
 * Synchronous drop-in replacement for legacy `Session.fromRestore(...)` in unit tests,
 * backed by `MemorySessionDataService` + `ArraySessionData` + `Session.fromData`.
 */
export function restoreTestSession(
  id: SessionId,
  events: readonly SessionEvent[],
  header: Partial<SessionHeader>,
  inheritedEventCount?: SessionLogOffset,
  projections?: readonly SessionMessageProjection[],
  eventState: SessionSeedEventState = 'snapshot',
): Session {
  const service = getSharedMemorySessionDataService()
  const resolvedHeader = normalizeHeader(id, header)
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
  /** Legacy shorthand tolerated from 0.2.x tests (`{ cwd: root }`). */
  readonly cwd?: string
}

/**
 * Async drop-in replacement for legacy `ctx.sessions.create(id, opts)` in integration tests.
 * Uses `ctx.sessionData` (when mounted) or a memory-backed `ArraySessionData`, then drives
 * `sessions.prepare(data, { mode: 'create' })` -> `await data.flush()` -> `enter` -> `announce`,
 * registering fiber teardown so `data.close()` and `detach()` run cleanly on `ctx.dispose()`.
 */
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
