import type { ApsisMemoryPageAdapter } from './types.js'

export interface AgentCommittedBaseline {
  readonly displayName: string
  readonly bio: string
  readonly homeGreeting: string
  readonly accentColor: string
  readonly primaryModelKey: string
}

export type AgentConflictField =
  | 'displayName'
  | 'bio'
  | 'homeGreeting'
  | 'accentColor'
  | 'primaryModel'
  | 'persona'
  | 'externalPath'

export interface AgentQueuedIntent {
  displayName?: string
  bio?: string
  homeGreeting?: string
  accentColor?: string
  primaryModelKey?: string
  personaMode?: 'managed' | 'external'
  managedContent?: string
  externalPath?: string
}

export interface AgentFailedDraft {
  displayName?: string
  bio?: string
  homeGreeting?: string
  accentColor?: string
  primaryModelKey?: string
  personaMode?: 'managed' | 'external'
  managedContent?: string
  externalPath?: string
  /** Original persona SHA-256 & epoch when `managedContent` failed, so stale failed drafts cannot silently inherit a newer remote SHA (`R4-P1-01`). */
  basePersonaSha256?: string | null
  basePersonaEpoch?: number
  errorMessage: string
}

const AGENT_FAILED_DATA_KEYS: ReadonlySet<string> = new Set([
  'displayName',
  'bio',
  'homeGreeting',
  'accentColor',
  'primaryModelKey',
  'managedContent',
  'externalPath',
])

export interface AgentCoordinatorSlot {
  /** Tracks profile incarnation (e.g. `profile.createdAt`) so recreating a purged slug never inherits old drafts (`R2-P1-07`, `R3-P1-07`). */
  incarnationKey: string | null
  tail: Promise<void>
  pendingCount: number
  /** Count of in-flight persona/external-link/growth operations (separated from profile-field saves for `R2-P1-04`). */
  pendingPersonaOps: number
  /** Monotonic counter bumped on every mutation enqueue & completion (detects stale hydration in `R2-P2-02`). */
  mutationSeq: number
  /** Incremented on forced Reload so pre-reload queued closures on `tail` become automatic no-ops (`R4-P1-06`). */
  queueGeneration: number
  /** Incremented only on real source transitions (link / unlink / SSE source switch). */
  sourceSeq: number
  /** Incremented on non-local-save persona transitions (growth accept/rollback, version rollback, external link/unlink, remote SHA change) (`R3-P1-03`). */
  personaEpoch: number
  /** Origin of the most recent persona commit so subscribers distinguish our own queued ACKs from growth/external updates (`R3-P1-02`). */
  lastPersonaCommitOrigin: 'local' | 'growth' | 'external' | 'rollback' | null
  intendedPersonaMode: 'managed' | 'external' | null
  lastCommittedBaseline: AgentCommittedBaseline | null
  /** Last server `updatedAt` confirmed by our own save or authoritative read (`R4-P1-05`, `R4-P2-01`). */
  lastCommittedUpdatedAt: string | null
  lastCommittedPersona: string | null
  lastCommittedPersonaSha256: string | null
  lastCommittedExternalPath: string | null
  /** Latest unsaved local textarea draft shared across mounts so unmounted 409/divergence callbacks never lose debounced C (`R5-P1-03`). */
  latestUnsavedPersonaDraft: string | null
  /** Actual currently in-flight profile field values so SSE self-echoes during remount aren't misclassified as remote conflicts (`R5-P2-03`). */
  inFlightProfileValues: {
    displayName?: string
    bio?: string
    homeGreeting?: string
    accentColor?: string
    primaryModelKey?: string
  }
  queuedIntent: AgentQueuedIntent
  failedDraft: AgentFailedDraft | null
  /** Conflict-suspended fields & preserved drafts survive tab switches and remounts (`R3-P1-04`, `R3-P1-05`). */
  conflictFields: Set<AgentConflictField>
  conflictDrafts: AgentQueuedIntent
}

export interface PersonaQueuedIntent {
  displayName?: string
  bio?: string
}

export interface PersonaFailedDraft {
  displayName?: string
  bio?: string
  errorMessage: string
}

export interface PersonaConfirmedState {
  readonly displayName: string
  readonly bio: string
  readonly avatar: string | undefined
}

export interface PersonaCoordinatorSlot {
  /** Tracks persona incarnation (`persona.createdAt`) so recreated IDs never inherit stale failures (`R3-P2-05`). */
  incarnationKey: string | null
  tail: Promise<void>
  pendingCount: number
  mutationSeq: number
  /** Per-persona failure sequence so an unrelated persona failure never blocks Done on another persona (`R3-P2-06`). */
  errorSeq: number
  /** Per-field submission sequence so an older failed write never overwrites a newer queued intent (`R3-P1-08`). */
  fieldSeqs: { displayName: number; bio: number }
  confirmed: PersonaConfirmedState | null
  queuedIntent: PersonaQueuedIntent
  failedDraft: PersonaFailedDraft | null
  /** Persisted avatar save error across form switches (`R3-P2-06`). */
  failedAvatarError: string | null
}

/**
 * UX-7.9 (`P1-01..07`, `R2-P1-01..07`, `R3-P1-01..10`, `R3-P2-01..06`):
 * Authoritative adapter-scoped autosave coordinator whose lifetime outlives transient editor
 * instances. Serializes writes per agentId / personaId across tab & partner switches, enforces
 * strict slot-object identity across delete/recreate incarnations, persists conflict drafts across
 * remounts, and broadcasts commit/failure/conflict updates to mounted editors.
 */
export class MemoryPageAutosaveCoordinator {
  private readonly adapter: ApsisMemoryPageAdapter
  private readonly agentSlots = new Map<string, AgentCoordinatorSlot>()
  private readonly personaSlots = new Map<string, PersonaCoordinatorSlot>()
  private readonly agentListeners = new Map<string, Set<() => void>>()
  private readonly personaListeners = new Map<string, Set<() => void>>()

  constructor(adapter: ApsisMemoryPageAdapter) {
    this.adapter = adapter
  }

  private createFreshAgentSlot(incarnationKey: string | null = null): AgentCoordinatorSlot {
    return {
      incarnationKey,
      tail: Promise.resolve(),
      pendingCount: 0,
      pendingPersonaOps: 0,
      mutationSeq: 0,
      queueGeneration: 0,
      sourceSeq: 0,
      personaEpoch: 0,
      lastPersonaCommitOrigin: null,
      intendedPersonaMode: null,
      lastCommittedBaseline: null,
      lastCommittedUpdatedAt: null,
      lastCommittedPersona: null,
      lastCommittedPersonaSha256: null,
      lastCommittedExternalPath: null,
      latestUnsavedPersonaDraft: null,
      inFlightProfileValues: {},
      queuedIntent: {},
      failedDraft: null,
      conflictFields: new Set(),
      conflictDrafts: {},
    }
  }

  private createFreshPersonaSlot(incarnationKey: string | null = null): PersonaCoordinatorSlot {
    return {
      incarnationKey,
      tail: Promise.resolve(),
      pendingCount: 0,
      mutationSeq: 0,
      errorSeq: 0,
      fieldSeqs: { displayName: 0, bio: 0 },
      confirmed: null,
      queuedIntent: {},
      failedDraft: null,
      failedAvatarError: null,
    }
  }

  /** Read-only slot lookup that NEVER creates or replaces a slot (`R3-P1-07`). */
  peekAgentSlot(agentId: string): AgentCoordinatorSlot | undefined {
    return this.agentSlots.get(agentId)
  }

  /** Exact slot-object identity check (`R3-P1-07`): false if pruned or replaced by a new incarnation. */
  isCurrentAgentSlot(agentId: string, slot: AgentCoordinatorSlot): boolean {
    return this.agentSlots.get(agentId) === slot
  }

  getAgentSlot(agentId: string, incarnationKey?: string | null): AgentCoordinatorSlot {
    let slot = this.agentSlots.get(agentId)
    if (!slot) {
      slot = this.createFreshAgentSlot(incarnationKey ?? null)
      this.agentSlots.set(agentId, slot)
      return slot
    }
    // R2-P1-07 & R3-P1-07: If a purged slug was recreated with a new `createdAt`, replace with a clean slot.
    if (
      incarnationKey &&
      slot.incarnationKey &&
      slot.incarnationKey !== incarnationKey
    ) {
      slot = this.createFreshAgentSlot(incarnationKey)
      this.agentSlots.set(agentId, slot)
      return slot
    }
    if (incarnationKey && !slot.incarnationKey) {
      slot.incarnationKey = incarnationKey
    }
    return slot
  }

  subscribeAgent(agentId: string, listener: () => void): () => void {
    let set = this.agentListeners.get(agentId)
    if (!set) {
      set = new Set()
      this.agentListeners.set(agentId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this.agentListeners.delete(agentId)
      }
    }
  }

  emitAgent(agentId: string): void {
    const set = this.agentListeners.get(agentId)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn()
      } catch {
        // Keep other listeners unaffected.
      }
    }
  }

  enqueueAgentTask<T>(
    agentId: string,
    run: () => Promise<T>,
    options?: {
      readonly isPersonaOp?: boolean
      readonly incarnationKey?: string | null
      readonly slot?: AgentCoordinatorSlot
    },
  ): Promise<T> {
    const slot = options?.slot ?? this.getAgentSlot(agentId, options?.incarnationKey)
    const isPersonaOp = options?.isPersonaOp === true
    const capturedQueueGen = slot.queueGeneration
    slot.pendingCount += 1
    if (isPersonaOp) slot.pendingPersonaOps += 1
    slot.mutationSeq += 1
    // R4-P1-06, R4-P1-07 & R5-P1-04: Centralized pre-run gate enforces slot-object identity,
    // forced-reload `queueGeneration`, AND live adapter snapshot existence/`createdAt` (works even after the whole page closes!).
    const next = slot.tail.then(() => {
      if (!this.isCurrentAgentSlot(agentId, slot) || slot.queueGeneration !== capturedQueueGen) {
        return undefined as T
      }
      const snap = this.adapter.state.getSnapshot()
      if (snap.agentsSnapshot !== null) {
        const live = snap.profiles.find(p => p.agentId === agentId)
        if (
          !live ||
          (live.createdAt && slot.incarnationKey && live.createdAt !== slot.incarnationKey)
        ) {
          if (this.agentSlots.get(agentId) === slot) {
            this.agentSlots.delete(agentId)
          }
          return undefined as T
        }
      }
      return run()
    })
    slot.tail = next.then(
      () => {
        slot.pendingCount = Math.max(0, slot.pendingCount - 1)
        if (isPersonaOp) slot.pendingPersonaOps = Math.max(0, slot.pendingPersonaOps - 1)
        slot.mutationSeq += 1
        if (this.isCurrentAgentSlot(agentId, slot)) {
          this.emitAgent(agentId)
        }
      },
      () => {
        slot.pendingCount = Math.max(0, slot.pendingCount - 1)
        if (isPersonaOp) slot.pendingPersonaOps = Math.max(0, slot.pendingPersonaOps - 1)
        slot.mutationSeq += 1
        if (this.isCurrentAgentSlot(agentId, slot)) {
          this.emitAgent(agentId)
        }
      },
    )
    return next
  }

  /** Invalidate all pre-reload queued tasks on `slot` (`R4-P1-06`). */
  invalidateAgentQueue(agentId: string, boundSlot?: AgentCoordinatorSlot | null): void {
    const slot = this.agentSlots.get(agentId)
    if (!slot) return
    if (boundSlot && slot !== boundSlot) return
    slot.queueGeneration += 1
    slot.queuedIntent = {}
    slot.latestUnsavedPersonaDraft = null
    slot.inFlightProfileValues = {}
    slot.conflictFields.clear()
    slot.conflictDrafts = {}
    slot.failedDraft = null
    slot.mutationSeq += 1
  }

  waitAgentIdle(agentId: string): Promise<void> {
    const slot = this.agentSlots.get(agentId)
    return slot ? slot.tail : Promise.resolve()
  }

  hasPendingAgentTask(agentId: string): boolean {
    return (this.agentSlots.get(agentId)?.pendingCount ?? 0) > 0
  }

  hasPendingAgentPersonaOp(agentId: string): boolean {
    return (this.agentSlots.get(agentId)?.pendingPersonaOps ?? 0) > 0
  }

  /**
   * Record a failure strictly against `boundSlot`. If the agent was deleted or recreated with a
   * newer incarnation slot while the task was in flight, this is a safe no-op (`R3-P1-07`).
   */
  recordAgentFailure(
    agentId: string,
    patch: Omit<AgentFailedDraft, 'errorMessage'>,
    errorMessage: string,
    boundSlot?: AgentCoordinatorSlot | null,
  ): void {
    const current = this.agentSlots.get(agentId)
    if (boundSlot && current !== boundSlot) {
      return
    }
    const slot = current ?? this.getAgentSlot(agentId)
    slot.failedDraft = {
      ...(slot.failedDraft ?? {}),
      ...patch,
      errorMessage,
    }
    slot.mutationSeq += 1
    this.emitAgent(agentId)
  }

  clearAgentFailedFields(
    agentId: string,
    keys: readonly (keyof Omit<AgentFailedDraft, 'errorMessage'>)[],
    boundSlot?: AgentCoordinatorSlot | null,
  ): void {
    const slot = this.agentSlots.get(agentId)
    if (!slot?.failedDraft) return
    if (boundSlot && slot !== boundSlot) return
    const next: AgentFailedDraft = { ...slot.failedDraft }
    for (const key of keys) {
      delete next[key]
    }
    // R3-P2-03: Only retain `failedDraft` when at least one real data field remains (never orphan `personaMode`).
    const remainingDataKeys = Object.keys(next).filter(k => AGENT_FAILED_DATA_KEYS.has(k))
    slot.failedDraft = remainingDataKeys.length > 0 ? next : null
    this.emitAgent(agentId)
  }

  clearAgentFailure(agentId: string, boundSlot?: AgentCoordinatorSlot | null): void {
    const slot = this.agentSlots.get(agentId)
    if (!slot) return
    if (boundSlot && slot !== boundSlot) return
    slot.failedDraft = null
    this.emitAgent(agentId)
  }

  markAgentConflict(
    agentId: string,
    field: AgentConflictField,
    draftPatch?: Partial<AgentQueuedIntent>,
    boundSlot?: AgentCoordinatorSlot | null,
  ): void {
    const slot = this.agentSlots.get(agentId)
    if (!slot) return
    if (boundSlot && slot !== boundSlot) return
    slot.conflictFields.add(field)
    if (draftPatch) {
      slot.conflictDrafts = { ...slot.conflictDrafts, ...draftPatch }
    }
    this.emitAgent(agentId)
  }

  clearAgentConflictField(
    agentId: string,
    field: AgentConflictField,
    boundSlot?: AgentCoordinatorSlot | null,
  ): void {
    const slot = this.agentSlots.get(agentId)
    if (!slot) return
    if (boundSlot && slot !== boundSlot) return
    if (!slot.conflictFields.has(field)) return
    slot.conflictFields.delete(field)
    const nextDrafts = { ...slot.conflictDrafts }
    switch (field) {
      case 'displayName':
        delete nextDrafts.displayName
        break
      case 'bio':
        delete nextDrafts.bio
        break
      case 'homeGreeting':
        delete nextDrafts.homeGreeting
        break
      case 'accentColor':
        delete nextDrafts.accentColor
        break
      case 'primaryModel':
        delete nextDrafts.primaryModelKey
        break
      case 'persona':
        delete nextDrafts.managedContent
        break
      case 'externalPath':
        delete nextDrafts.externalPath
        break
    }
    slot.conflictDrafts = nextDrafts
  }

  clearAllAgentConflicts(agentId: string, boundSlot?: AgentCoordinatorSlot | null): void {
    const slot = this.agentSlots.get(agentId)
    if (!slot) return
    if (boundSlot && slot !== boundSlot) return
    slot.conflictFields.clear()
    slot.conflictDrafts = {}
  }

  deleteAgentSlot(agentId: string): void {
    this.agentSlots.delete(agentId)
  }

  /**
   * Prune removed partners AND partners whose `createdAt` incarnation changed (`R2-P1-07`, `R4-P1-07`).
   */
  pruneRemovedAgents(
    activeAgents: ReadonlySet<string> | ReadonlyMap<string, string | null>,
  ): void {
    for (const [agentId, slot] of [...this.agentSlots.entries()]) {
      if (activeAgents instanceof Map) {
        if (!activeAgents.has(agentId)) {
          this.agentSlots.delete(agentId)
          continue
        }
        const liveCreatedAt = activeAgents.get(agentId) ?? null
        if (liveCreatedAt && slot.incarnationKey && slot.incarnationKey !== liveCreatedAt) {
          this.agentSlots.delete(agentId)
        }
      } else if (!activeAgents.has(agentId)) {
        this.agentSlots.delete(agentId)
      }
    }
  }

  // ── User Persona Slots ──

  peekPersonaSlot(personaId: string): PersonaCoordinatorSlot | undefined {
    return this.personaSlots.get(personaId)
  }

  isCurrentPersonaSlot(personaId: string, slot: PersonaCoordinatorSlot): boolean {
    return this.personaSlots.get(personaId) === slot
  }

  getPersonaSlot(personaId: string, incarnationKey?: string | null): PersonaCoordinatorSlot {
    let slot = this.personaSlots.get(personaId)
    if (!slot) {
      slot = this.createFreshPersonaSlot(incarnationKey ?? null)
      this.personaSlots.set(personaId, slot)
      return slot
    }
    if (
      incarnationKey &&
      slot.incarnationKey &&
      slot.incarnationKey !== incarnationKey
    ) {
      slot = this.createFreshPersonaSlot(incarnationKey)
      this.personaSlots.set(personaId, slot)
      return slot
    }
    if (incarnationKey && !slot.incarnationKey) {
      slot.incarnationKey = incarnationKey
    }
    return slot
  }

  subscribePersona(personaId: string, listener: () => void): () => void {
    let set = this.personaListeners.get(personaId)
    if (!set) {
      set = new Set()
      this.personaListeners.set(personaId, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) {
        this.personaListeners.delete(personaId)
      }
    }
  }

  emitPersona(personaId: string): void {
    const set = this.personaListeners.get(personaId)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn()
      } catch {
        // Keep other listeners unaffected.
      }
    }
  }

  enqueuePersonaTask<T>(
    personaId: string,
    run: () => Promise<T>,
    options?: { readonly incarnationKey?: string | null; readonly slot?: PersonaCoordinatorSlot },
  ): Promise<T> {
    const slot = options?.slot ?? this.getPersonaSlot(personaId, options?.incarnationKey)
    slot.pendingCount += 1
    slot.mutationSeq += 1
    // R4-P1-07 & R5-P1-04: Centralized slot identity + live adapter snapshot check (works even when page is closed).
    const next = slot.tail.then(() => {
      if (!this.isCurrentPersonaSlot(personaId, slot)) {
        return undefined as T
      }
      const snap = this.adapter.state.getSnapshot()
      if (snap.agentsSnapshot !== null) {
        const live = snap.userPersonas.find(p => p.personaId === personaId)
        if (
          !live ||
          (live.createdAt && slot.incarnationKey && live.createdAt !== slot.incarnationKey)
        ) {
          if (this.personaSlots.get(personaId) === slot) {
            this.personaSlots.delete(personaId)
          }
          return undefined as T
        }
      }
      return run()
    })
    slot.tail = next.then(
      () => {
        slot.pendingCount = Math.max(0, slot.pendingCount - 1)
        slot.mutationSeq += 1
        if (this.isCurrentPersonaSlot(personaId, slot)) {
          this.emitPersona(personaId)
        }
      },
      () => {
        slot.pendingCount = Math.max(0, slot.pendingCount - 1)
        slot.mutationSeq += 1
        if (this.isCurrentPersonaSlot(personaId, slot)) {
          this.emitPersona(personaId)
        }
      },
    )
    return next
  }

  waitPersonaIdle(personaId: string): Promise<void> {
    const slot = this.personaSlots.get(personaId)
    return slot ? slot.tail : Promise.resolve()
  }

  hasPendingPersonaTask(personaId: string): boolean {
    return (this.personaSlots.get(personaId)?.pendingCount ?? 0) > 0
  }

  recordPersonaFailure(
    personaId: string,
    patch: Omit<PersonaFailedDraft, 'errorMessage'>,
    errorMessage: string,
    options?: {
      readonly slot?: PersonaCoordinatorSlot | null
      readonly fieldSeqs?: Partial<{ readonly displayName: number; readonly bio: number }>
    },
  ): void {
    const current = this.personaSlots.get(personaId)
    if (options?.slot && current !== options.slot) {
      return
    }
    const slot = current ?? this.getPersonaSlot(personaId)
    slot.errorSeq += 1

    // R3-P1-08: Never overwrite a newer queued submission's state with an older failed write's value.
    const filtered: Omit<PersonaFailedDraft, 'errorMessage'> = {}
    if (
      patch.displayName !== undefined &&
      (options?.fieldSeqs?.displayName === undefined ||
        options.fieldSeqs.displayName === slot.fieldSeqs.displayName)
    ) {
      filtered.displayName = patch.displayName
    }
    if (
      patch.bio !== undefined &&
      (options?.fieldSeqs?.bio === undefined || options.fieldSeqs.bio === slot.fieldSeqs.bio)
    ) {
      filtered.bio = patch.bio
    }

    if (Object.keys(filtered).length > 0) {
      slot.failedDraft = {
        ...(slot.failedDraft ?? {}),
        ...filtered,
        errorMessage,
      }
    }
    slot.mutationSeq += 1
    this.emitPersona(personaId)
  }

  clearPersonaFailedFields(
    personaId: string,
    keys: readonly (keyof Omit<PersonaFailedDraft, 'errorMessage'>)[],
    boundSlot?: PersonaCoordinatorSlot | null,
  ): void {
    const slot = this.personaSlots.get(personaId)
    if (!slot?.failedDraft) return
    if (boundSlot && slot !== boundSlot) return
    const next: PersonaFailedDraft = { ...slot.failedDraft }
    for (const key of keys) {
      delete next[key]
    }
    const remainingKeys = Object.keys(next).filter(k => k !== 'errorMessage')
    slot.failedDraft = remainingKeys.length > 0 ? next : null
    this.emitPersona(personaId)
  }

  clearPersonaFailure(personaId: string, boundSlot?: PersonaCoordinatorSlot | null): void {
    const slot = this.personaSlots.get(personaId)
    if (!slot) return
    if (boundSlot && slot !== boundSlot) return
    slot.failedDraft = null
    slot.failedAvatarError = null
    this.emitPersona(personaId)
  }

  deletePersonaSlot(personaId: string): void {
    this.personaSlots.delete(personaId)
  }

  pruneRemovedPersonas(
    activePersonas: ReadonlySet<string> | ReadonlyMap<string, string | null>,
  ): void {
    for (const [personaId, slot] of [...this.personaSlots.entries()]) {
      if (activePersonas instanceof Map) {
        if (!activePersonas.has(personaId)) {
          this.personaSlots.delete(personaId)
          continue
        }
        const liveCreatedAt = activePersonas.get(personaId) ?? null
        if (liveCreatedAt && slot.incarnationKey && slot.incarnationKey !== liveCreatedAt) {
          this.personaSlots.delete(personaId)
        }
      } else if (!activePersonas.has(personaId)) {
        this.personaSlots.delete(personaId)
      }
    }
  }
}

const COORDINATORS = new WeakMap<ApsisMemoryPageAdapter, MemoryPageAutosaveCoordinator>()

export function getAutosaveCoordinator(
  adapter: ApsisMemoryPageAdapter,
): MemoryPageAutosaveCoordinator {
  let existing = COORDINATORS.get(adapter)
  if (!existing) {
    existing = new MemoryPageAutosaveCoordinator(adapter)
    COORDINATORS.set(adapter, existing)
  }
  return existing
}
