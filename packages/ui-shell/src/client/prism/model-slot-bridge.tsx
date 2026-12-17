import {
  Component,
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import type { HostObservable } from '../shell/layout-store.js'

// ---------------------------------------------------------------------------
// Decoupled DSH model child-slot contracts (zero runtime coupling to ui-renderer)
// ---------------------------------------------------------------------------

export const MODEL_OPTIONS_SLOT_NAME = 'conversation.input.model.options'
export const MODEL_PANE_SLOT_NAME = 'conversation.input.model.pane'
export const MODEL_LABEL_SLOT_NAME = 'conversation.input.model.label'
export const AGENT_TEAM_OPTION_ID = 'agent-team'
export const TEAM_DISABLE_MODAL_ATTR = 'data-apsis-team-disable-modal'

/**
 * Explicit allowlist of presets that mount `@deepseek-ai/dsh-tool-agent-team`.
 *
 * Root `tool-agent-team` is disabled in `bundle-app/cordis.patch.yml`, so only
 * these Apsis engineering/subagent-capable presets receive `team_task_*` tools
 * and `TEAM_POLICY`; `apsis-chat`, `minimal`, `standard`, `ptc`, `cordis`,
 * group chats, and unknown/unloaded presets must not allow enabling Agent Team.
 */
export const TEAM_CAPABLE_PRESET_IDS: ReadonlySet<string> = new Set([
  'apsis-task',
  'apsis-creator',
  'apsis',
])

export type BridgedSlotKind = 'single' | 'list' | 'keyed'
export type BridgedSlotScope = 'root' | 'session' | 'session-maybe'

/** Data identifying a keyed contribution displayed as a detail pane of the model menu. */
export interface ModelMenuPaneRef {
  readonly key: string
  readonly title: string
}

/** Selection state and feedback shared by menu option entries and detail panes. */
export interface ModelMenuControls {
  readonly locked: boolean
  readonly dismiss: () => void
  readonly reportFailure: (message: string) => void
}

/** Root-menu controls for opening plugin-owned settings panes. */
export interface ModelMenuOptions extends ModelMenuControls {
  readonly openPane: (pane: ModelMenuPaneRef) => void
}

/** Catalog data forwarded to `conversation.input.model.label` entries. */
export interface ModelLabelOwnerLike {
  readonly provider: { readonly id: string; readonly name: string }
  readonly model: {
    readonly id: string
    readonly name: string
    readonly [key: string]: unknown
  }
  readonly placement: 'trigger' | 'menu' | 'option'
  readonly selected: boolean
}

export type ModelSlotTranslate = (key: string, params?: Record<string, unknown>) => string

export type KeyedStandardSourceLike = (
  key: string,
  member?: string,
) => HostObservable<unknown> | undefined

/** Minimal StoreInstance contract matching `@deepseek-ai/dsh-client-store`. */
export interface ModelSlotStoreInstanceLike extends HostObservable<unknown> {
  readonly actions: Readonly<Record<string, (...args: unknown[]) => unknown>>
  clearPersisted?: () => void
}

/** Minimal StoreHandle contract matching `@deepseek-ai/dsh-client-store`. */
export interface ModelSlotStoreHandleLike {
  readonly spec?: unknown
  create(scopeKey?: string): ModelSlotStoreInstanceLike
}

/** Registration-side StoreDecl (`StoreHandle` or exclusive `() => StoreHandle` factory). */
export type ModelSlotStoreDeclLike =
  | ModelSlotStoreHandleLike
  | (() => ModelSlotStoreHandleLike)

export interface ModelSlotStoredEntryLike {
  readonly component?: unknown
  readonly options: {
    readonly key?: string
    readonly id?: string
    readonly order?: number
    readonly priority?: number
  }
  readonly store?: ModelSlotStoreDeclLike | undefined
  readonly inject?: ((...args: unknown[]) => Record<string, unknown>) | undefined
  readonly locale?: string | undefined
  readonly registrant?: string | undefined
}

export interface ModelSlotSpecLike {
  readonly kind?: string
  readonly scope?: string
}

export interface ModelSlotSessionReferenceLike {
  readonly sessionId: string
  readonly binding: unknown
}

export interface ModelSlotScopeBindingSnapshotLike {
  readonly key?: string
  readonly ctx?: unknown
}

export interface ModelSlotScopeAdapterLike {
  readonly current?: HostObservable<ModelSlotScopeBindingSnapshotLike>
  bindingSource?(
    reference?: ModelSlotSessionReferenceLike,
  ): HostObservable<ModelSlotScopeBindingSnapshotLike>
}

export type SessionBindingLookup = (sessionId: string) => unknown

export interface ModelSlotRendererHostLike {
  storeOf?(
    entry: ModelSlotStoredEntryLike,
    scopeBinding?: unknown,
  ): ModelSlotStoreInstanceLike | undefined
  scope?(scope: string): ModelSlotScopeAdapterLike | undefined
}

export interface ModelSlotBridgeRegistryLike {
  subscribe?(key: string, fn: () => void): () => void
  getVersion?(key: string): number
  entriesOfSlot?(key: string): readonly ModelSlotStoredEntryLike[]
  entries?(key: string): readonly ModelSlotStoredEntryLike[]
  specDynamic?(key: string): ModelSlotSpecLike | undefined
  spec?(key: string): ModelSlotSpecLike | undefined
  storeOf?(
    entry: ModelSlotStoredEntryLike,
    scopeBinding?: unknown,
  ): ModelSlotStoreInstanceLike | undefined
  readonly _host?: ModelSlotRendererHostLike | undefined
  hostFace?(): ModelSlotRendererHostLike | undefined
}

export interface ModelSlotLocaleFaceLike {
  bind(ns: string): (key: never, params?: Record<string, unknown>) => string
  getSnapshot?(): { readonly revision?: number; readonly active?: string }
  subscribe?(fn: () => void): () => void
}

export interface ModelOptionFilterContext {
  readonly agentTeamAllowed?: boolean
  readonly presetId?: string | null
  readonly isChatMode?: boolean
  readonly isGroupChat?: boolean
  readonly agentTeamEnabled: boolean
}

// ---------------------------------------------------------------------------
// Unified Agent Team Capability Guard (Explicit Preset Allowlist + Group Chat)
// ---------------------------------------------------------------------------

/**
 * Single source of truth deciding whether Agent Team may be enabled for a session.
 *
 * Uses the explicit allowlist `TEAM_CAPABLE_PRESET_IDS` (`apsis-task`,
 * `apsis-creator`, `apsis`) matching `bundle-app/presets/*.patch.yml`. Returns
 * `false` for group chats, Chat mode, `apsis-chat`, `minimal`, `standard`,
 * `ptc`, `cordis`, or any unknown/unloaded preset.
 */
export function isAgentTeamAllowedForSession(
  presetId: string | null | undefined,
  isGroupChat: boolean,
  modeKind?: string | null,
): boolean {
  if (isGroupChat) return false
  if (modeKind === 'chat') return false
  const normalizedPreset = typeof presetId === 'string' ? presetId.trim() : ''
  if (normalizedPreset.length === 0) return false
  return TEAM_CAPABLE_PRESET_IDS.has(normalizedPreset)
}

function resolveAgentTeamAllowed(context: ModelOptionFilterContext): boolean {
  if (typeof context.agentTeamAllowed === 'boolean') {
    return context.agentTeamAllowed
  }
  return isAgentTeamAllowedForSession(
    context.presetId,
    Boolean(context.isGroupChat),
    context.isChatMode ? 'chat' : undefined,
  )
}

/**
 * Decides whether a bridged `conversation.input.model.options` entry should appear
 * for the current session.
 *
 * On restricted sessions (any preset outside `TEAM_CAPABLE_PRESET_IDS` or shared
 * group chats), `agent-team` is hidden unless `agentTeam` projection already has
 * `enabled === true` (so a legacy/pre-enabled session can still turn it off cleanly).
 */
export function shouldShowModelOptionEntry(
  entry: Pick<ModelSlotStoredEntryLike, 'options'>,
  context: ModelOptionFilterContext,
): boolean {
  if (entry.options.id === AGENT_TEAM_OPTION_ID) {
    if (!resolveAgentTeamAllowed(context) && !context.agentTeamEnabled) {
      return false
    }
  }
  return true
}

/**
 * Decides whether a bridged `conversation.input.model.pane` key may be opened or
 * remain open for the current session (mirrors `shouldShowModelOptionEntry`).
 */
export function shouldAllowModelPaneEntry(
  paneKey: string,
  context: ModelOptionFilterContext,
): boolean {
  if (paneKey === AGENT_TEAM_OPTION_ID) {
    if (!resolveAgentTeamAllowed(context) && !context.agentTeamEnabled) {
      return false
    }
  }
  return true
}

/**
 * Filters and orders surviving `conversation.input.model.options` entries by
 * ascending `order` (default `0`, preserving ledger order on ties).
 */
export function filterAndSortModelOptionEntries(
  entries: readonly ModelSlotStoredEntryLike[],
  context: ModelOptionFilterContext,
): readonly ModelSlotStoredEntryLike[] {
  const visible = entries.filter(entry => shouldShowModelOptionEntry(entry, context))
  if (visible.length <= 1) return visible
  return [...visible].sort((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0))
}

// ---------------------------------------------------------------------------
// Cell-based abdication survivor resolution (SlotCore shadowing contract)
// ---------------------------------------------------------------------------

const SINGLE_CELL_KEY = Symbol('single-cell')

function cellKeyForEntry(
  entry: ModelSlotStoredEntryLike,
  kind: BridgedSlotKind,
): string | symbol | ModelSlotStoredEntryLike {
  if (kind === 'single') return SINGLE_CELL_KEY
  if (kind === 'keyed') return entry.options.key ?? entry
  return entry.options.id ?? entry
}

/**
 * Computes the priority-ordered live candidate list for a slot from public
 * `entries()` + `entriesOfSlot()` APIs: preserves lower-priority backup entries
 * per cell for ErrorBoundary abdication while respecting any entries already
 * abdicated globally by SlotCore.
 */
export function resolveLiveSlotEntries(
  slots: ModelSlotBridgeRegistryLike | null | undefined,
  slotName: string,
  kind: BridgedSlotKind,
): readonly ModelSlotStoredEntryLike[] {
  if (!slots) return EMPTY_ENTRIES
  const hasAll = typeof slots.entries === 'function'
  const hasWinners = typeof slots.entriesOfSlot === 'function'
  if (!hasAll && !hasWinners) return EMPTY_ENTRIES

  const rawAll = hasAll ? (slots.entries?.(slotName) ?? EMPTY_ENTRIES) : EMPTY_ENTRIES
  const rawWinners = hasWinners ? (slots.entriesOfSlot?.(slotName) ?? EMPTY_ENTRIES) : EMPTY_ENTRIES

  if (!hasAll) return rawWinners
  if (rawAll.length === 0) return EMPTY_ENTRIES
  if (!hasWinners) return rawAll

  // Map each cell's current SlotCore winner so we never resurrect entries that
  // were already globally abdicated in SlotCore, while keeping all lower-priority
  // backups after the winner available for local ErrorBoundary abdication.
  const winnerByCell = new Map<string | symbol | ModelSlotStoredEntryLike, ModelSlotStoredEntryLike>()
  for (const winner of rawWinners) {
    const cell = cellKeyForEntry(winner, kind)
    if (!winnerByCell.has(cell)) {
      winnerByCell.set(cell, winner)
    }
  }

  const seenWinnerForCell = new Set<string | symbol | ModelSlotStoredEntryLike>()
  const live: ModelSlotStoredEntryLike[] = []
  for (const entry of rawAll) {
    const cell = cellKeyForEntry(entry, kind)
    const winner = winnerByCell.get(cell)
    if (winner === undefined) continue
    if (!seenWinnerForCell.has(cell)) {
      if (entry !== winner) continue
      seenWinnerForCell.add(cell)
    }
    live.push(entry)
  }
  return live
}

/**
 * Selects the highest-priority non-abdicated survivor for each cell.
 * Preserves priority/ledger order so list slots can subsequently filter and sort by `order`.
 */
export function selectSurvivingEntries(
  candidates: readonly ModelSlotStoredEntryLike[],
  kind: BridgedSlotKind,
  abdicated: ReadonlySet<ModelSlotStoredEntryLike>,
): readonly ModelSlotStoredEntryLike[] {
  if (candidates.length === 0) return EMPTY_ENTRIES
  const seenCells = new Set<string | symbol | ModelSlotStoredEntryLike>()
  const survivors: ModelSlotStoredEntryLike[] = []
  for (const entry of candidates) {
    if (abdicated.has(entry)) continue
    const cell = cellKeyForEntry(entry, kind)
    if (seenCells.has(cell)) continue
    seenCells.add(cell)
    survivors.push(entry)
  }
  return survivors
}

// ---------------------------------------------------------------------------
// Standard props extraction (forward session/global kit, strip slot-local owner props)
// ---------------------------------------------------------------------------

const EXCLUDED_SLOT_LOCAL_PROPS = new Set<string>([
  't',
  'locked',
  'children',
  'renderSlot',
  'renderSlotChain',
  'SessionProvider',
  'useStore',
  'actions',
])

/**
 * Extracts standard framework props (`sessionId`, `useSession`, `useSessions`,
 * `useProjection`, `useSessionStatus`, `renderFactorySlot`, etc.) from the parent
 * `conversation.input.model` slot props while stripping slot-local owner props
 * (`locked`, Apsis's own `t`, etc.).
 */
export function extractForwardedStandardProps(
  runtimeProps: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const forwarded: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(runtimeProps)) {
    if (EXCLUDED_SLOT_LOCAL_PROPS.has(key)) continue
    forwarded[key] = value
  }
  return forwarded
}

// ---------------------------------------------------------------------------
// `inject()` & `store` materialization matching `ui-renderer/src/client/scoped-slots.tsx`
// ---------------------------------------------------------------------------

type SelectorFn<T, S> = (snapshot: T) => S
type EqualityFn<S> = (left: S, right: S) => boolean

type BoundSnapshotHook<T = unknown> = <S = T>(
  selector?: SelectorFn<T, S>,
  equal?: EqualityFn<S>,
) => S

type BoundKeyedSnapshotHook = (
  keyOrSelector: string | ((value: unknown) => unknown),
  second?: string | ((value: unknown) => unknown) | ((left: unknown, right: unknown) => boolean),
  equal?: (left: unknown, right: unknown) => boolean,
) => unknown

const NOOP_UNSUBSCRIBE = (): void => {}
const ABSENT_OBSERVABLE: HostObservable<undefined> = Object.freeze({
  getSnapshot: () => undefined,
  subscribe: () => NOOP_UNSUBSCRIBE,
})

const identity = <T,>(value: T): T => value

function standardHookPropName(name: string): string {
  return `use${name[0]?.toUpperCase() ?? ''}${name.slice(1)}`
}

const observableHookCache = new WeakMap<object, BoundSnapshotHook>()
const keyedHookCache = new WeakMap<object, BoundKeyedSnapshotHook>()

interface SelectorCache<T, S> {
  hasValue: boolean
  source: HostObservable<T>
  raw: T
  selector: SelectorFn<T, S>
  value: S
}

/**
 * Binds a bare `HostObservable<T>` into an identity-stable React selector hook
 * backed by `useSyncExternalStore`, supporting optional `selector` and `equal`.
 */
export function bindBridgedObservableHook<T>(source: HostObservable<T>): BoundSnapshotHook<T> {
  const existing = observableHookCache.get(source as object)
  if (existing !== undefined) {
    return existing as BoundSnapshotHook<T>
  }

  const subscribe = (listener: () => void): (() => void) => source.subscribe(listener)

  const hook: BoundSnapshotHook<T> = function useBridgedObservable<S = T>(
    selector?: SelectorFn<T, S>,
    equal?: EqualityFn<S>,
  ): S {
    const effectiveSelector = (selector ?? identity) as SelectorFn<T, S>
    const cacheRef = useRef<SelectorCache<T, S> | null>(null)

    const getSelectedSnapshot = useCallback((): S => {
      const raw = source.getSnapshot()
      const cached = cacheRef.current
      if (
        cached !== null &&
        cached.hasValue &&
        Object.is(cached.source, source) &&
        Object.is(cached.raw, raw) &&
        Object.is(cached.selector, effectiveSelector)
      ) {
        return cached.value
      }

      const next = effectiveSelector(raw)
      const isEqual = equal ?? Object.is
      if (
        cached !== null &&
        cached.hasValue &&
        Object.is(cached.source, source) &&
        isEqual(cached.value, next)
      ) {
        cached.raw = raw
        cached.selector = effectiveSelector
        return cached.value
      }

      cacheRef.current = {
        hasValue: true,
        source,
        raw,
        selector: effectiveSelector,
        value: next,
      }
      return next
    }, [source, effectiveSelector, equal])

    return useSyncExternalStore(subscribe, getSelectedSnapshot, getSelectedSnapshot)
  }

  observableHookCache.set(source as object, hook as BoundSnapshotHook)
  return hook
}

/**
 * Binds a keyed source resolver (`(key, member?) => HostObservable | undefined`)
 * into an identity-stable React selector hook matching `ui-renderer/bindings.tsx`.
 */
export function bindBridgedKeyedObservableHook(
  source: KeyedStandardSourceLike,
): BoundKeyedSnapshotHook {
  const existing = keyedHookCache.get(source as object)
  if (existing !== undefined) return existing

  const hook: BoundKeyedSnapshotHook = function useBridgedKeyedObservable(
    keyOrSelector,
    second,
    equal,
  ): unknown {
    let key: string | undefined
    let member: string | undefined
    let selector: ((value: unknown) => unknown) | undefined
    let equality: ((left: unknown, right: unknown) => boolean) | undefined

    if (typeof keyOrSelector !== 'string') {
      selector = keyOrSelector
      equality = second as ((left: unknown, right: unknown) => boolean) | undefined
    } else if (typeof second === 'string') {
      key = keyOrSelector
      member = second
    } else {
      key = keyOrSelector
      selector = second as ((value: unknown) => unknown) | undefined
      equality = equal
    }

    const resolved =
      key === undefined
        ? undefined
        : member === undefined
          ? source(key)
          : source(key, member)
    const useValue = bindBridgedObservableHook(resolved ?? ABSENT_OBSERVABLE)
    return useValue(selector ?? identity, equality)
  }

  keyedHookCache.set(source as object, hook)
  return hook
}

/**
 * Transforms an entry's `inject()` result identically to `ui-renderer`'s
 * `bindInjectSources` (`hooks` -> `use<Name>`, `keyedHooks` -> `use<Name>`).
 */
export function bindInjectFace(
  face: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const rawHooks = face.hooks
  const rawKeyedHooks = face.keyedHooks
  if (rawHooks === undefined && rawKeyedHooks === undefined) return face

  const bound: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(face)) {
    if (key === 'hooks' || key === 'keyedHooks') continue
    bound[key] = value
  }

  if (rawHooks && typeof rawHooks === 'object') {
    for (const [name, source] of Object.entries(rawHooks as Record<string, unknown>)) {
      if (
        source &&
        typeof source === 'object' &&
        typeof (source as HostObservable<unknown>).getSnapshot === 'function' &&
        typeof (source as HostObservable<unknown>).subscribe === 'function'
      ) {
        bound[standardHookPropName(name)] = bindBridgedObservableHook(
          source as HostObservable<unknown>,
        )
      }
    }
  }

  if (rawKeyedHooks && typeof rawKeyedHooks === 'object') {
    for (const [name, source] of Object.entries(rawKeyedHooks as Record<string, unknown>)) {
      if (typeof source === 'function') {
        bound[standardHookPropName(name)] = bindBridgedKeyedObservableHook(
          source as KeyedStandardSourceLike,
        )
      }
    }
  }

  return bound
}

const EMPTY_PROPS: Readonly<Record<string, unknown>> = Object.freeze({})

function isStoreInstanceLike(value: unknown): value is ModelSlotStoreInstanceLike {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.getSnapshot === 'function' &&
    typeof rec.subscribe === 'function' &&
    typeof rec.actions === 'object' &&
    rec.actions !== null
  )
}

export interface HostRegistryStoreResolution {
  readonly hostOwned: boolean
  readonly instance: ModelSlotStoreInstanceLike | undefined
}

function isLiveScopedBinding(
  snapshot: unknown,
  sessionId: string,
): snapshot is ModelSlotScopeBindingSnapshotLike {
  if (!snapshot || typeof snapshot !== 'object') return false
  const rec = snapshot as Record<string, unknown>
  return rec.key === sessionId && 'ctx' in rec && rec.ctx !== undefined
}

/**
 * Resolves `entry.store` through the live host `SlotRegistry`'s canonical `_stores`
 * map (`slots.storeOf` or `SlotRegistry._host.storeOf` / `hostFace().storeOf`) so
 * a shared `StoreHandle` mounted on both a bridged model slot and a native host
 * slot returns the EXACT same `StoreInstanceLike` (`===`) and rides `bindStoreScope`.
 *
 * Follows `dsh-client-ui-session`'s real `SessionReference` contract:
 *   1. Checks `adapter.current?.getSnapshot()` for the active main session;
 *   2. Otherwise looks up `owner = getSessionBinding?.(sessionId)` and calls
 *      `adapter.bindingSource({ sessionId, binding: owner }).getSnapshot()`.
 *
 * Fail-closed invariant: when a real host `storeOf` IS present on `slots`,
 * missing bindings or resolution errors throw (landing in the entry ErrorBoundary)
 * rather than silently minting a duplicate split local store instance.
 */
export function resolveHostRegistryStoreInstance(
  slots: ModelSlotBridgeRegistryLike | null | undefined,
  entry: ModelSlotStoredEntryLike,
  scope: BridgedSlotScope,
  sessionId: string | undefined,
  getSessionBinding?: SessionBindingLookup,
): HostRegistryStoreResolution {
  if (!slots || entry.store === undefined) {
    return { hostOwned: false, instance: undefined }
  }

  const hostFace: ModelSlotRendererHostLike | undefined =
    slots._host ??
    (typeof slots.hostFace === 'function' ? slots.hostFace() : undefined)

  const hasDirectStoreOf = typeof slots.storeOf === 'function'
  const hasHostFaceStoreOf = typeof hostFace?.storeOf === 'function'
  if (!hasDirectStoreOf && !hasHostFaceStoreOf) {
    return { hostOwned: false, instance: undefined }
  }

  const storeOf = hasDirectStoreOf
    ? (e: ModelSlotStoredEntryLike, binding?: unknown) => slots.storeOf!(e, binding)
    : (e: ModelSlotStoredEntryLike, binding?: unknown) => hostFace!.storeOf!(e, binding)

  if (scope === 'root') {
    const resolved = storeOf(entry, undefined)
    if (!isStoreInstanceLike(resolved)) {
      throw new Error('Bridged slot host storeOf did not return a valid root StoreInstance')
    }
    return { hostOwned: true, instance: resolved }
  }

  if (sessionId === undefined) {
    throw new Error('Bridged session-scoped store resolution requires a sessionId')
  }

  const adapter = typeof hostFace?.scope === 'function' ? hostFace.scope('session') : undefined
  let scopeBinding: ModelSlotScopeBindingSnapshotLike | undefined

  const currentSnap = adapter?.current?.getSnapshot?.()
  if (isLiveScopedBinding(currentSnap, sessionId)) {
    scopeBinding = currentSnap
  }

  if (scopeBinding === undefined && typeof adapter?.bindingSource === 'function') {
    const owner = getSessionBinding?.(sessionId)
    if (owner !== undefined) {
      const refSnap = adapter.bindingSource({ sessionId, binding: owner })?.getSnapshot?.()
      if (isLiveScopedBinding(refSnap, sessionId)) {
        scopeBinding = refSnap
      }
    }
  }

  if (scopeBinding !== undefined) {
    const resolved = storeOf(entry, scopeBinding)
    if (!isStoreInstanceLike(resolved)) {
      throw new Error(
        `Bridged slot host storeOf did not return a valid StoreInstance for session "${sessionId}"`,
      )
    }
    return { hostOwned: true, instance: resolved }
  }

  // Custom mock/adapter providing direct `slots.storeOf` without a `scope` adapter.
  if (hasDirectStoreOf && adapter === undefined) {
    const resolved = storeOf(entry, { key: sessionId })
    if (!isStoreInstanceLike(resolved)) {
      throw new Error(
        `Bridged slot direct storeOf did not return a valid StoreInstance for session "${sessionId}"`,
      )
    }
    return { hostOwned: true, instance: resolved }
  }

  // Fail closed on a real host SlotRegistry when no live session binding is available:
  // NEVER fall back to local `handle.create()`, which would silently split store state.
  throw new Error(
    `Bridged slot could not resolve live host session binding for store under session "${sessionId}"`,
  )
}

function createBridgedStoreInstance(
  storeDecl: ModelSlotStoreDeclLike | undefined,
  scope: BridgedSlotScope,
  sessionId: string | undefined,
): ModelSlotStoreInstanceLike | undefined {
  if (storeDecl === undefined) return undefined
  const handle = typeof storeDecl === 'function' ? storeDecl() : storeDecl
  if (!handle || typeof handle.create !== 'function') return undefined
  return scope === 'root' || sessionId === undefined
    ? handle.create()
    : handle.create(sessionId)
}

/**
 * Evaluates `entry.inject` with declaration-derived positional arguments
 * matching `ui-renderer/scoped-slots.tsx:172-185`:
 *   - session/session-maybe: `(sessionId)` or `(sessionId, actions)`
 *   - root: `()` or `(actions)`
 */
export function runBridgedEntryInject(
  entry: Pick<ModelSlotStoredEntryLike, 'inject'>,
  scope: BridgedSlotScope,
  sessionId: string | undefined,
  actions: Readonly<Record<string, (...args: unknown[]) => unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  const injectFn = entry.inject
  if (typeof injectFn !== 'function') return EMPTY_PROPS

  const args: unknown[] = []
  if (scope !== 'root') args.push(sessionId)
  if (actions !== undefined) args.push(actions)
  const rawFace = injectFn(...args)
  return rawFace && typeof rawFace === 'object' ? bindInjectFace(rawFace) : EMPTY_PROPS
}

// ---------------------------------------------------------------------------
// Locale seat derivation keyed by `(localeFace, namespace, revision)`
// ---------------------------------------------------------------------------

const localeSeatCache = new WeakMap<
  ModelSlotLocaleFaceLike,
  Map<string, { revision: number; t: ModelSlotTranslate }>
>()

const FALLBACK_TRANSLATE: ModelSlotTranslate = key => key

export function resolveBridgedLocaleTranslate(
  locale: ModelSlotLocaleFaceLike | null | undefined,
  namespace: string | undefined,
  revision: number,
): ModelSlotTranslate | undefined {
  if (namespace === undefined) return undefined
  if (!locale || typeof locale.bind !== 'function') return FALLBACK_TRANSLATE

  let byNamespace = localeSeatCache.get(locale)
  if (byNamespace === undefined) {
    byNamespace = new Map()
    localeSeatCache.set(locale, byNamespace)
  }

  const cached = byNamespace.get(namespace)
  if (cached !== undefined && cached.revision === revision) {
    return cached.t
  }

  const rawBound = locale.bind(namespace) as ModelSlotTranslate
  // Fresh closure identity per revision so memoized plugin children re-render on locale switch.
  const versionedT: ModelSlotTranslate = (key, params) => rawBound(key, params)
  byNamespace.set(namespace, { revision, t: versionedT })
  return versionedT
}

// ---------------------------------------------------------------------------
// Shared Agent Team `inject` wrapper (covers BOTH 0.2.2-rc.3 options & 0.2.3+ pane)
// ---------------------------------------------------------------------------

export interface AgentTeamInjectWrapperCallbacks {
  readonly agentTeamAllowed: boolean
  readonly onRestrictedTeamDisabled?: () => void
  readonly onTeamActionSuccess?: (
    originSessionId: string | undefined,
    baselineFailureSeq: number,
  ) => void
  readonly getFailureSeq?: () => number
  readonly teamDisableModalTagger?: TeamDisableModalTagger | null
}

/**
 * Wraps `agent-team`'s `selectTeamMode` and `requestDisableConfirmation` callbacks
 * uniformly whether they are injected into `conversation.input.model.options`
 * (locked `0.2.2-rc.3` `TeamModeToggle`) or `conversation.input.model.pane`
 * (`0.2.3+` `TeamModePane`).
 */
export function wrapAgentTeamInjectedProps(
  injected: Readonly<Record<string, unknown>>,
  getEntryT: () => ModelSlotTranslate | undefined,
  getOriginSessionId: () => string | undefined,
  callbacksRef: { readonly current: AgentTeamInjectWrapperCallbacks },
): Readonly<Record<string, unknown>> {
  const rawSelect = injected.selectTeamMode
  const rawRequestDisable = injected.requestDisableConfirmation
  if (typeof rawSelect !== 'function' && typeof rawRequestDisable !== 'function') {
    return injected
  }

  const wrapped: Record<string, unknown> = { ...injected }

  if (typeof rawSelect === 'function') {
    const selectFn = rawSelect as (enabled: boolean) => Promise<string | null> | string | null
    wrapped.selectTeamMode = async (enabled: boolean): Promise<string | null> => {
      const {
        agentTeamAllowed: allowed,
        onRestrictedTeamDisabled: exitRestricted,
        onTeamActionSuccess: notifySuccess,
        getFailureSeq,
      } = callbacksRef.current
      if (!allowed && enabled) {
        // Hard guard: never re-enable Agent Team on restricted presets/group chats.
        return null
      }
      const originSessionId = getOriginSessionId()
      const baselineSeq = getFailureSeq?.() ?? 0
      const failure = await selectFn(enabled)
      if (failure === null) {
        notifySuccess?.(originSessionId, baselineSeq)
        if (!allowed && !enabled) {
          exitRestricted?.()
        }
      }
      return failure
    }
  }

  if (typeof rawRequestDisable === 'function') {
    const requestDisableFn = rawRequestDisable as () => void
    wrapped.requestDisableConfirmation = (): void => {
      const tagger = callbacksRef.current.teamDisableModalTagger
      const expectedTitle = getEntryT()?.('disable.title')
      tagger?.arm(expectedTitle)
      requestDisableFn()
      tagger?.checkNow()
    }
  }

  return wrapped
}

// ---------------------------------------------------------------------------
// Scoped `TeamDisableConfirmation` Modal Tagger (Rule 33 surgical targeting)
// ---------------------------------------------------------------------------

export interface TeamDisableModalTagger {
  /** Arm direct-child `document.body` observation right before `requestDisableConfirmation()`. */
  arm(expectedTitle?: string): void
  /** Synchronously check `document.body` right after `requestDisableConfirmation()` returns. */
  checkNow(): void
  /** Tear down observer/timers and remove any stamped attribute (zero residue on hot-unload). */
  dispose(): void
}

export interface TeamDisableModalTaggerOptions {
  readonly getDocument?: () => Document | undefined
  readonly mountTimeoutMs?: number
}

const DEFAULT_MODAL_MOUNT_TIMEOUT_MS = 2_000

function isElementLike(node: unknown): node is Element {
  return (
    typeof node === 'object' &&
    node !== null &&
    (node as { readonly nodeType?: number }).nodeType === 1 &&
    typeof (node as { readonly getAttribute?: unknown }).getAttribute === 'function'
  )
}

function collectDirectBodyDialogs(doc: Document): Element[] {
  const body = doc.body
  if (!body) return []
  const dialogs: Element[] = []
  const topNodes = Array.from(body.childNodes ?? [])
  for (const child of topNodes) {
    if (!isElementLike(child)) continue
    if (child.getAttribute('role') !== 'presentation') continue
    for (const nested of Array.from(child.childNodes ?? [])) {
      if (!isElementLike(nested)) continue
      if (
        nested.getAttribute('role') === 'dialog' &&
        nested.getAttribute('aria-modal') === 'true'
      ) {
        dialogs.push(nested)
      }
    }
  }
  return dialogs
}

/**
 * Stamps `data-apsis-team-disable-modal="true"` ONLY onto the body-portaled
 * `<Modal>` opened by `requestDisableConfirmation()`, leaving all ordinary
 * native Modals (e.g., `RenameSession`) completely untouched.
 *
 * Self-cleans as soon as the stamped dialog unmounts from `document.body`, on
 * timeout if no modal appears, or immediately on `dispose()`.
 */
export function createTeamDisableModalTagger(
  options: TeamDisableModalTaggerOptions = {},
): TeamDisableModalTagger {
  const getDoc =
    options.getDocument ?? (() => (typeof document !== 'undefined' ? document : undefined))
  const mountTimeoutMs = options.mountTimeoutMs ?? DEFAULT_MODAL_MOUNT_TIMEOUT_MS

  let disposed = false
  let waitingForMount = false
  let expectedTitle: string | undefined
  let preExistingDialogs = new Set<Element>()
  let stampedDialog: Element | null = null
  let observer: MutationObserver | null = null
  let timeoutId: ReturnType<typeof setTimeout> | null = null
  let rafId: number | null = null
  let observedDoc: Document | null = null

  const clearTimers = (): void => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId)
      timeoutId = null
    }
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = null
    }
  }

  const stopObserver = (): void => {
    if (observer !== null) {
      try {
        observer.disconnect()
      } catch {
        // Ignore disconnect errors during teardown.
      }
      observer = null
    }
    observedDoc = null
  }

  const unstamp = (): void => {
    if (stampedDialog !== null) {
      try {
        stampedDialog.removeAttribute(TEAM_DISABLE_MODAL_ATTR)
      } catch {
        // Ignore detached/readonly element errors.
      }
      stampedDialog = null
    }
  }

  const resetWatch = (): void => {
    waitingForMount = false
    expectedTitle = undefined
    preExistingDialogs = new Set()
    clearTimers()
    stopObserver()
    unstamp()
  }

  const matchesDisableModal = (dialog: Element): boolean => {
    if (preExistingDialogs.has(dialog)) return false
    const label = dialog.getAttribute('aria-label')?.trim() ?? ''
    if (expectedTitle !== undefined) {
      return label === expectedTitle
    }
    if (label.length > 0) return true
    if (typeof dialog.querySelector === 'function') {
      return dialog.querySelector('[data-modal-autofocus]') !== null
    }
    return false
  }

  const reconcile = (): void => {
    if (disposed) return
    const doc = observedDoc ?? getDoc()
    if (!doc?.body) {
      resetWatch()
      return
    }

    if (stampedDialog !== null) {
      if (!doc.body.contains(stampedDialog)) {
        resetWatch()
      }
      return
    }

    if (!waitingForMount) return

    const dialogs = collectDirectBodyDialogs(doc)
    const match = dialogs.find(matchesDisableModal)
    if (!match) return

    match.setAttribute(TEAM_DISABLE_MODAL_ATTR, 'true')
    stampedDialog = match
    waitingForMount = false
    preExistingDialogs = new Set()
    clearTimers()
  }

  const arm = (title?: string): void => {
    if (disposed) return
    resetWatch()

    const doc = getDoc()
    if (!doc?.body) return
    observedDoc = doc

    const normalizedTitle =
      typeof title === 'string' && title.trim().length > 0 && title.trim() !== 'disable.title'
        ? title.trim()
        : undefined
    expectedTitle = normalizedTitle
    preExistingDialogs = new Set(collectDirectBodyDialogs(doc))
    waitingForMount = true

    if (typeof MutationObserver === 'function') {
      try {
        observer = new MutationObserver(() => {
          reconcile()
        })
        observer.observe(doc.body, { childList: true, subtree: false })
      } catch {
        observer = null
      }
    }

    queueMicrotask(() => {
      reconcile()
    })

    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(() => {
        rafId = null
        reconcile()
      })
    }

    if (mountTimeoutMs > 0) {
      timeoutId = setTimeout(() => {
        timeoutId = null
        if (waitingForMount && stampedDialog === null) {
          resetWatch()
        }
      }, mountTimeoutMs)
    }
  }

  return {
    arm,
    checkNow: reconcile,
    dispose() {
      if (disposed) return
      disposed = true
      resetWatch()
    },
  }
}

// ---------------------------------------------------------------------------
// Reactive slot & locale subscription hooks
// ---------------------------------------------------------------------------

const EMPTY_ENTRIES: readonly ModelSlotStoredEntryLike[] = Object.freeze([])

function resolveSlotScope(
  slots: ModelSlotBridgeRegistryLike | null | undefined,
  slotName: string,
): BridgedSlotScope {
  const rawSpec =
    typeof slots?.specDynamic === 'function'
      ? slots.specDynamic(slotName)
      : typeof slots?.spec === 'function'
        ? slots.spec(slotName)
        : undefined
  const scope = rawSpec?.scope
  if (scope === 'root' || scope === 'session' || scope === 'session-maybe') {
    return scope
  }
  return 'session'
}

/**
 * Subscribes reactively to live priority-ordered entries of a child slot WITHOUT
 * declaring the slot (strictly preserving SlotCore's one-declarer-per-slot invariant).
 */
export function useBridgedSlotEntries(
  slots: ModelSlotBridgeRegistryLike | null | undefined,
  slotName: string,
  kind: BridgedSlotKind = 'list',
): readonly ModelSlotStoredEntryLike[] {
  const localVersionRef = useRef(0)

  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (!slots || typeof slots.subscribe !== 'function') return NOOP_UNSUBSCRIBE
      return slots.subscribe(slotName, () => {
        localVersionRef.current += 1
        listener()
      })
    },
    [slots, slotName],
  )

  const getVersion = useCallback((): number => {
    if (!slots) return 0
    if (typeof slots.getVersion === 'function') {
      return slots.getVersion(slotName)
    }
    return localVersionRef.current
  }, [slots, slotName])

  const version = useSyncExternalStore(subscribe, getVersion, getVersion)

  return useMemo(
    () => resolveLiveSlotEntries(slots, slotName, kind),
    // `version` is the intentional invalidation signal for `entries()` / `entriesOfSlot()`.
    [slots, slotName, kind, version],
  )
}

/**
 * Tracks locally abdicated `StoredEntry` references for one bridged slot,
 * pruning stale references automatically whenever entries are unregistered or replaced.
 */
export function useSlotAbdicationState(
  candidates: readonly ModelSlotStoredEntryLike[],
): {
  readonly abdicated: ReadonlySet<ModelSlotStoredEntryLike>
  readonly abdicate: (entry: ModelSlotStoredEntryLike) => void
} {
  const [abdicated, setAbdicated] = useState<ReadonlySet<ModelSlotStoredEntryLike>>(
    () => new Set(),
  )

  useEffect(() => {
    setAbdicated(prev => {
      if (prev.size === 0) return prev
      const liveSet = new Set(candidates)
      let changed = false
      const next = new Set<ModelSlotStoredEntryLike>()
      for (const item of prev) {
        if (liveSet.has(item)) {
          next.add(item)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [candidates])

  const abdicate = useCallback((entry: ModelSlotStoredEntryLike) => {
    setAbdicated(prev => {
      if (prev.has(entry)) return prev
      const next = new Set(prev)
      next.add(entry)
      return next
    })
  }, [])

  return { abdicated, abdicate }
}

/**
 * Subscribes to `ctx.locale` revision changes so bridged child entries update
 * their localized strings immediately when the user switches languages.
 */
export function useBridgedLocaleRevision(
  locale: ModelSlotLocaleFaceLike | null | undefined,
): number {
  const localVersionRef = useRef(0)

  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      if (!locale || typeof locale.subscribe !== 'function') return NOOP_UNSUBSCRIBE
      return locale.subscribe(() => {
        localVersionRef.current += 1
        listener()
      })
    },
    [locale],
  )

  const getRevision = useCallback((): number => {
    if (!locale) return 0
    if (typeof locale.getSnapshot === 'function') {
      const snap = locale.getSnapshot()
      if (snap && typeof snap.revision === 'number') {
        return snap.revision
      }
    }
    return localVersionRef.current
  }, [locale])

  return useSyncExternalStore(subscribe, getRevision, getRevision)
}

// ---------------------------------------------------------------------------
// Per-entry ErrorBoundary & lifecycle-bound entry renderer
// ---------------------------------------------------------------------------

interface BridgedSlotErrorBoundaryProps {
  readonly slotKey: string
  readonly entry: ModelSlotStoredEntryLike
  readonly entryId: string
  readonly fallback?: ReactNode
  readonly onAbdicate?: (entry: ModelSlotStoredEntryLike) => void
  readonly onError?: (slotKey: string, entryId: string, error: unknown) => void
  readonly children: ReactNode
}

interface BridgedSlotErrorBoundaryState {
  readonly failed: boolean
}

class BridgedSlotErrorBoundary extends Component<
  BridgedSlotErrorBoundaryProps,
  BridgedSlotErrorBoundaryState
> {
  override state: BridgedSlotErrorBoundaryState = { failed: false }

  static getDerivedStateFromError(): BridgedSlotErrorBoundaryState {
    return { failed: true }
  }

  override componentDidCatch(error: unknown): void {
    this.props.onAbdicate?.(this.props.entry)
    this.props.onError?.(this.props.slotKey, this.props.entryId, error)
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return this.props.fallback ?? null
    }
    return this.props.children
  }
}

export interface EntryLifecycleBinding {
  readonly entry: ModelSlotStoredEntryLike
  readonly sessionId: string | undefined
  readonly scope: BridgedSlotScope
  readonly storeInstance: ModelSlotStoreInstanceLike | undefined
  readonly storeProps: Readonly<Record<string, unknown>>
  readonly injected: Readonly<Record<string, unknown>>
}

export interface BridgedEntryBindingCache {
  /** Evicts session-scoped bindings immediately when the active session changes (even while menu is closed). */
  syncSession(sessionId: string | undefined): void
  getOrCreate(
    entry: ModelSlotStoredEntryLike,
    scope: BridgedSlotScope,
    sessionId: string | undefined,
    slots?: ModelSlotBridgeRegistryLike | null,
    getSessionBinding?: SessionBindingLookup,
  ): EntryLifecycleBinding
  clear(): void
}

/**
 * Component-lifecycle-bound cache holding at most the single active session's
 * store instances and `inject()` results (zero global `Map<sessionId, ...>`).
 *
 * - Prefers resolving `entry.store` via the host `SlotRegistry`'s canonical
 *   `storeOf` so shared `StoreHandle` instances remain `===` identical to native
 *   host slots and ride `bindStoreScope` lifecycle.
 * - `syncSession(sessionId)` drops the previous session's bindings immediately
 *   even if the model menu is closed and no `model.label` is registered.
 */
export function createBridgedEntryBindingCache(): BridgedEntryBindingCache {
  let activeSessionId: string | undefined
  let hasActiveSession = false
  let rootByEntry = new WeakMap<ModelSlotStoredEntryLike, EntryLifecycleBinding>()
  let sessionByEntry = new WeakMap<ModelSlotStoredEntryLike, EntryLifecycleBinding>()
  let rootStoreByHandle = new WeakMap<ModelSlotStoreHandleLike, ModelSlotStoreInstanceLike>()
  let sessionStoreByHandle = new WeakMap<ModelSlotStoreHandleLike, ModelSlotStoreInstanceLike>()

  const evictSession = (nextSessionId: string | undefined): void => {
    activeSessionId = nextSessionId
    hasActiveSession = true
    sessionByEntry = new WeakMap()
    sessionStoreByHandle = new WeakMap()
  }

  const resolveLocalStoreInstance = (
    storeDecl: ModelSlotStoreDeclLike | undefined,
    scope: BridgedSlotScope,
    sessionId: string | undefined,
  ): ModelSlotStoreInstanceLike | undefined => {
    if (storeDecl === undefined) return undefined
    // Exclusive store factory (`() => StoreHandle`) mints a per-entry instance.
    if (typeof storeDecl === 'function') {
      return createBridgedStoreInstance(storeDecl, scope, sessionId)
    }
    // Shared `StoreHandle` fallback when host `SlotRegistry.storeOf` is unavailable.
    const storeMap = scope === 'root' ? rootStoreByHandle : sessionStoreByHandle
    const existing = storeMap.get(storeDecl)
    if (existing !== undefined) return existing
    const created = createBridgedStoreInstance(storeDecl, scope, sessionId)
    if (created !== undefined) {
      storeMap.set(storeDecl, created)
    }
    return created
  }

  return {
    syncSession(sessionId) {
      if (!hasActiveSession) {
        activeSessionId = sessionId
        hasActiveSession = true
        return
      }
      if (activeSessionId !== sessionId) {
        evictSession(sessionId)
      }
    },
    getOrCreate(entry, scope, sessionId, slots, getSessionBinding) {
      let targetMap: WeakMap<ModelSlotStoredEntryLike, EntryLifecycleBinding>
      if (scope === 'root') {
        targetMap = rootByEntry
      } else {
        if (!hasActiveSession || activeSessionId !== sessionId) {
          evictSession(sessionId)
        }
        targetMap = sessionByEntry
      }

      // If the host SlotRegistry owns this entry's StoreHandle, resolve directly
      // (failing closed on missing host bindings instead of splitting store state)
      // so we always share the exact canonical instance (`===`) and pick up any
      // `bindStoreScope` generation refresh immediately.
      const hostResolution =
        entry.store !== undefined
          ? resolveHostRegistryStoreInstance(slots, entry, scope, sessionId, getSessionBinding)
          : { hostOwned: false, instance: undefined }

      const existing = targetMap.get(entry)
      if (
        existing !== undefined &&
        existing.scope === scope &&
        (scope === 'root' || existing.sessionId === sessionId) &&
        (!hostResolution.hostOwned || existing.storeInstance === hostResolution.instance)
      ) {
        return existing
      }

      const storeInstance = hostResolution.hostOwned
        ? hostResolution.instance
        : resolveLocalStoreInstance(entry.store, scope, sessionId)
      const storeProps: Readonly<Record<string, unknown>> =
        storeInstance !== undefined
          ? {
              useStore: bindBridgedObservableHook(storeInstance),
              actions: storeInstance.actions,
            }
          : EMPTY_PROPS
      const injected = runBridgedEntryInject(entry, scope, sessionId, storeInstance?.actions)
      const created: EntryLifecycleBinding = {
        entry,
        sessionId,
        scope,
        storeInstance,
        storeProps,
        injected,
      }
      targetMap.set(entry, created)
      return created
    },
    clear() {
      activeSessionId = undefined
      hasActiveSession = false
      rootByEntry = new WeakMap()
      sessionByEntry = new WeakMap()
      rootStoreByHandle = new WeakMap()
      sessionStoreByHandle = new WeakMap()
    },
  }
}

interface BridgedEntryHostProps {
  readonly entry: ModelSlotStoredEntryLike
  readonly scope: BridgedSlotScope
  readonly sessionId: string | undefined
  readonly slots?: ModelSlotBridgeRegistryLike | null
  readonly getSessionBinding?: SessionBindingLookup
  readonly bindingCache?: BridgedEntryBindingCache | null
  readonly standardProps: Readonly<Record<string, unknown>>
  readonly ownerProps: Readonly<Record<string, unknown>>
  readonly locale: ModelSlotLocaleFaceLike | null | undefined
  readonly localeRevision: number
  readonly transformInjected?: (
    injected: Readonly<Record<string, unknown>>,
    getEntryT: () => ModelSlotTranslate | undefined,
    getOriginSessionId: () => string | undefined,
  ) => Readonly<Record<string, unknown>>
}

function isRenderableComponent(
  value: unknown,
): value is ComponentType<Record<string, unknown>> {
  if (typeof value === 'function') return true
  if (typeof value === 'object' && value !== null && '$$typeof' in value) return true
  return false
}

const entryInstanceIds = new WeakMap<ModelSlotStoredEntryLike, number>()
let nextEntryInstanceId = 1

function getEntryInstanceId(entry: ModelSlotStoredEntryLike): number {
  let id = entryInstanceIds.get(entry)
  if (id === undefined) {
    id = nextEntryInstanceId++
    entryInstanceIds.set(entry, id)
  }
  return id
}

function BridgedEntryHost({
  entry,
  scope,
  sessionId,
  slots,
  getSessionBinding,
  bindingCache,
  standardProps,
  ownerProps,
  locale,
  localeRevision,
  transformInjected,
}: BridgedEntryHostProps): ReactNode {
  const localBindingRef = useRef<EntryLifecycleBinding | null>(null)
  const entryT = resolveBridgedLocaleTranslate(locale, entry.locale, localeRevision)
  const entryTRef = useRef<ModelSlotTranslate | undefined>(entryT)
  entryTRef.current = entryT
  const sessionIdRef = useRef<string | undefined>(sessionId)
  sessionIdRef.current = sessionId
  const getEntryT = useCallback(() => entryTRef.current, [])
  const getOriginSessionId = useCallback(() => sessionIdRef.current, [])

  const renderable = isRenderableComponent(entry.component)

  // Bind store resolution and `entry.inject(sessionId, actions)` strictly to the
  // mounted bridge lifecycle (zero global `Map<sessionId, ...>`).
  let binding: EntryLifecycleBinding | null = null
  if (renderable) {
    if (bindingCache) {
      binding = bindingCache.getOrCreate(entry, scope, sessionId, slots, getSessionBinding)
    } else {
      const hostResolution =
        entry.store !== undefined
          ? resolveHostRegistryStoreInstance(slots, entry, scope, sessionId, getSessionBinding)
          : { hostOwned: false, instance: undefined }
      let local = localBindingRef.current
      if (
        local === null ||
        local.entry !== entry ||
        local.sessionId !== sessionId ||
        local.scope !== scope ||
        (hostResolution.hostOwned && local.storeInstance !== hostResolution.instance)
      ) {
        const storeInstance = hostResolution.hostOwned
          ? hostResolution.instance
          : createBridgedStoreInstance(entry.store, scope, sessionId)
        const storeProps: Readonly<Record<string, unknown>> =
          storeInstance !== undefined
            ? {
                useStore: bindBridgedObservableHook(storeInstance),
                actions: storeInstance.actions,
              }
            : EMPTY_PROPS
        const injected = runBridgedEntryInject(entry, scope, sessionId, storeInstance?.actions)
        local = { entry, sessionId, scope, storeInstance, storeProps, injected }
        localBindingRef.current = local
      }
      binding = local
    }
  }

  const rawInjected = binding?.injected ?? EMPTY_PROPS
  const effectiveInjected = useMemo(
    () =>
      transformInjected
        ? transformInjected(rawInjected, getEntryT, getOriginSessionId)
        : rawInjected,
    [rawInjected, transformInjected, getEntryT, getOriginSessionId],
  )

  if (!renderable || binding === null) return null
  const Comp = entry.component as ComponentType<Record<string, unknown>>

  const finalProps: Record<string, unknown> = {
    ...standardProps,
    ...(entryT !== undefined ? { t: entryT } : {}),
    ...binding.storeProps,
    ...effectiveInjected,
    ...ownerProps,
  }

  return <Comp {...finalProps} />
}

function resolveEntryStableKey(
  entry: ModelSlotStoredEntryLike,
  index: number,
  sessionId: string | undefined,
): string {
  const identityPart =
    entry.options.id ??
    entry.options.key ??
    entry.registrant ??
    String(index)
  return `${identityPart}:${String(getEntryInstanceId(entry))}:${sessionId ?? ''}`
}

// ---------------------------------------------------------------------------
// High-level bridged render components (`options`, `pane`, `label`)
// ---------------------------------------------------------------------------

export interface BridgedModelOptionsViewProps {
  readonly entries: readonly ModelSlotStoredEntryLike[]
  readonly filterContext?: ModelOptionFilterContext
  readonly scope?: BridgedSlotScope
  readonly slots?: ModelSlotBridgeRegistryLike | null
  readonly getSessionBinding?: SessionBindingLookup
  readonly bindingCache?: BridgedEntryBindingCache | null
  readonly agentTeamAllowed?: boolean
  readonly onRestrictedTeamDisabled?: () => void
  readonly onTeamActionSuccess?: (
    originSessionId: string | undefined,
    baselineFailureSeq: number,
  ) => void
  readonly getFailureSeq?: () => number
  readonly teamDisableModalTagger?: TeamDisableModalTagger | null
  readonly sessionId: string | undefined
  readonly standardProps: Readonly<Record<string, unknown>>
  readonly controls: ModelMenuOptions
  readonly locale: ModelSlotLocaleFaceLike | null | undefined
  readonly localeRevision: number
  readonly abdicated?: ReadonlySet<ModelSlotStoredEntryLike>
  readonly onAbdicate?: (entry: ModelSlotStoredEntryLike) => void
  readonly onEntryError?: (slotKey: string, entryId: string, error: unknown) => void
}

/** Renders all surviving `conversation.input.model.options` entries with per-entry isolation & abdication. */
export function BridgedModelOptionsView({
  entries,
  filterContext,
  scope = 'session',
  slots,
  getSessionBinding,
  bindingCache,
  agentTeamAllowed: providedAgentTeamAllowed,
  onRestrictedTeamDisabled,
  onTeamActionSuccess,
  getFailureSeq,
  teamDisableModalTagger,
  sessionId,
  standardProps,
  controls,
  locale,
  localeRevision,
  abdicated: externalAbdicated,
  onAbdicate: externalOnAbdicate,
  onEntryError,
}: BridgedModelOptionsViewProps): ReactNode {
  const internalAbdication = useSlotAbdicationState(entries)
  const abdicated = externalAbdicated ?? internalAbdication.abdicated
  const onAbdicate = externalOnAbdicate ?? internalAbdication.abdicate

  const agentTeamAllowed =
    typeof providedAgentTeamAllowed === 'boolean'
      ? providedAgentTeamAllowed
      : filterContext
        ? resolveAgentTeamAllowed(filterContext)
        : true

  const callbacksRef = useRef<AgentTeamInjectWrapperCallbacks>({
    agentTeamAllowed,
    onRestrictedTeamDisabled,
    onTeamActionSuccess,
    getFailureSeq,
    teamDisableModalTagger,
  })
  callbacksRef.current = {
    agentTeamAllowed,
    onRestrictedTeamDisabled,
    onTeamActionSuccess,
    getFailureSeq,
    teamDisableModalTagger,
  }

  // Wrap locked 0.2.2-rc.3 `TeamModeToggle` (`id: 'agent-team'`) callbacks identically to 0.2.3+ `TeamModePane`.
  const transformAgentTeamOptionInjected = useCallback(
    (
      injected: Readonly<Record<string, unknown>>,
      getEntryT: () => ModelSlotTranslate | undefined,
      getOriginSessionId: () => string | undefined,
    ): Readonly<Record<string, unknown>> =>
      wrapAgentTeamInjectedProps(injected, getEntryT, getOriginSessionId, callbacksRef),
    [],
  )

  const visibleEntries = useMemo(() => {
    const survivors = selectSurvivingEntries(entries, 'list', abdicated)
    if (filterContext) {
      return filterAndSortModelOptionEntries(survivors, filterContext)
    }
    if (survivors.length <= 1) return survivors
    return [...survivors].sort((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0))
  }, [entries, abdicated, filterContext])

  if (visibleEntries.length === 0) return null
  const ownerProps = controls as unknown as Readonly<Record<string, unknown>>

  return (
    <>
      {visibleEntries.map((entry, index) => {
        const entryId = entry.options.id ?? entry.registrant ?? String(index)
        const key = resolveEntryStableKey(entry, index, sessionId)
        const isAgentTeamEntry = entry.options.id === AGENT_TEAM_OPTION_ID
        return (
          <BridgedSlotErrorBoundary
            key={key}
            slotKey={MODEL_OPTIONS_SLOT_NAME}
            entry={entry}
            entryId={entryId}
            onAbdicate={onAbdicate}
            onError={onEntryError}
          >
            <BridgedEntryHost
              entry={entry}
              scope={scope}
              sessionId={sessionId}
              slots={slots}
              getSessionBinding={getSessionBinding}
              bindingCache={bindingCache}
              standardProps={standardProps}
              ownerProps={ownerProps}
              locale={locale}
              localeRevision={localeRevision}
              transformInjected={isAgentTeamEntry ? transformAgentTeamOptionInjected : undefined}
            />
          </BridgedSlotErrorBoundary>
        )
      })}
    </>
  )
}

export interface BridgedModelPaneViewProps {
  readonly entries: readonly ModelSlotStoredEntryLike[]
  readonly paneKey: string
  readonly scope?: BridgedSlotScope
  readonly slots?: ModelSlotBridgeRegistryLike | null
  readonly getSessionBinding?: SessionBindingLookup
  readonly bindingCache?: BridgedEntryBindingCache | null
  readonly agentTeamAllowed?: boolean
  readonly agentTeamEnabled?: boolean
  readonly onRestrictedTeamDisabled?: () => void
  readonly onTeamActionSuccess?: (
    originSessionId: string | undefined,
    baselineFailureSeq: number,
  ) => void
  readonly getFailureSeq?: () => number
  readonly teamDisableModalTagger?: TeamDisableModalTagger | null
  readonly sessionId: string | undefined
  readonly standardProps: Readonly<Record<string, unknown>>
  readonly controls: ModelMenuControls
  readonly locale: ModelSlotLocaleFaceLike | null | undefined
  readonly localeRevision: number
  readonly abdicated?: ReadonlySet<ModelSlotStoredEntryLike>
  readonly onAbdicate?: (entry: ModelSlotStoredEntryLike) => void
  readonly onEntryError?: (slotKey: string, entryId: string, error: unknown) => void
}

/** Renders the highest-priority surviving keyed `conversation.input.model.pane` entry with error isolation & abdication. */
export function BridgedModelPaneView({
  entries,
  paneKey,
  scope = 'session',
  slots,
  getSessionBinding,
  bindingCache,
  agentTeamAllowed = true,
  agentTeamEnabled = false,
  onRestrictedTeamDisabled,
  onTeamActionSuccess,
  getFailureSeq,
  teamDisableModalTagger,
  sessionId,
  standardProps,
  controls,
  locale,
  localeRevision,
  abdicated: externalAbdicated,
  onAbdicate: externalOnAbdicate,
  onEntryError,
}: BridgedModelPaneViewProps): ReactNode {
  const internalAbdication = useSlotAbdicationState(entries)
  const abdicated = externalAbdicated ?? internalAbdication.abdicated
  const onAbdicate = externalOnAbdicate ?? internalAbdication.abdicate

  const paneAllowed = shouldAllowModelPaneEntry(paneKey, {
    agentTeamAllowed,
    agentTeamEnabled,
  })

  const entry = useMemo(() => {
    if (!paneAllowed) return null
    const survivors = selectSurvivingEntries(entries, 'keyed', abdicated)
    return survivors.find(candidate => candidate.options.key === paneKey) ?? null
  }, [paneAllowed, entries, abdicated, paneKey])

  // Keep latest callbacks in refs so wrapped `selectTeamMode` / `requestDisableConfirmation`
  // never churn identity or hold stale handlers.
  const callbacksRef = useRef<AgentTeamInjectWrapperCallbacks>({
    agentTeamAllowed,
    onRestrictedTeamDisabled,
    onTeamActionSuccess,
    getFailureSeq,
    teamDisableModalTagger,
  })
  callbacksRef.current = {
    agentTeamAllowed,
    onRestrictedTeamDisabled,
    onTeamActionSuccess,
    getFailureSeq,
    teamDisableModalTagger,
  }

  const transformInjected = useCallback(
    (
      injected: Readonly<Record<string, unknown>>,
      getEntryT: () => ModelSlotTranslate | undefined,
      getOriginSessionId: () => string | undefined,
    ): Readonly<Record<string, unknown>> => {
      if (paneKey !== AGENT_TEAM_OPTION_ID) return injected
      return wrapAgentTeamInjectedProps(injected, getEntryT, getOriginSessionId, callbacksRef)
    },
    [paneKey],
  )

  if (!entry) return null

  const ownerProps = controls as unknown as Readonly<Record<string, unknown>>
  const key = resolveEntryStableKey(entry, 0, sessionId)

  return (
    <BridgedSlotErrorBoundary
      key={key}
      slotKey={MODEL_PANE_SLOT_NAME}
      entry={entry}
      entryId={paneKey}
      onAbdicate={onAbdicate}
      onError={onEntryError}
    >
      <BridgedEntryHost
        entry={entry}
        scope={scope}
        sessionId={sessionId}
        slots={slots}
        getSessionBinding={getSessionBinding}
        bindingCache={bindingCache}
        standardProps={standardProps}
        ownerProps={ownerProps}
        locale={locale}
        localeRevision={localeRevision}
        transformInjected={transformInjected}
      />
    </BridgedSlotErrorBoundary>
  )
}

export interface BridgedModelLabelViewProps {
  readonly entry?: ModelSlotStoredEntryLike | undefined
  readonly entries?: readonly ModelSlotStoredEntryLike[]
  readonly scope?: BridgedSlotScope
  readonly slots?: ModelSlotBridgeRegistryLike | null
  readonly getSessionBinding?: SessionBindingLookup
  readonly bindingCache?: BridgedEntryBindingCache | null
  readonly owner: ModelLabelOwnerLike
  readonly fallback: ReactNode
  readonly sessionId: string | undefined
  readonly standardProps: Readonly<Record<string, unknown>>
  readonly locale: ModelSlotLocaleFaceLike | null | undefined
  readonly localeRevision: number
  readonly abdicated?: ReadonlySet<ModelSlotStoredEntryLike>
  readonly onAbdicate?: (entry: ModelSlotStoredEntryLike) => void
  readonly onEntryError?: (slotKey: string, entryId: string, error: unknown) => void
}

/** Renders the highest-priority surviving `conversation.input.model.label` entry with abdication & fallback. */
export function BridgedModelLabelView({
  entry: singleEntry,
  entries: candidateEntries,
  scope = 'session',
  slots,
  getSessionBinding,
  bindingCache,
  owner,
  fallback,
  sessionId,
  standardProps,
  locale,
  localeRevision,
  abdicated: externalAbdicated,
  onAbdicate: externalOnAbdicate,
  onEntryError,
}: BridgedModelLabelViewProps): ReactNode {
  const candidates = useMemo<readonly ModelSlotStoredEntryLike[]>(() => {
    if (candidateEntries !== undefined) return candidateEntries
    return singleEntry !== undefined ? [singleEntry] : EMPTY_ENTRIES
  }, [candidateEntries, singleEntry])

  const internalAbdication = useSlotAbdicationState(candidates)
  const abdicated = externalAbdicated ?? internalAbdication.abdicated
  const onAbdicate = externalOnAbdicate ?? internalAbdication.abdicate

  const activeEntry = useMemo(
    () => selectSurvivingEntries(candidates, 'single', abdicated)[0],
    [candidates, abdicated],
  )

  if (!activeEntry) return fallback
  const entryId = activeEntry.registrant ?? 'model-label'
  const key = `${resolveEntryStableKey(activeEntry, 0, sessionId)}:${owner.provider.id}:${owner.model.id}:${owner.placement}`

  return (
    <BridgedSlotErrorBoundary
      key={key}
      slotKey={MODEL_LABEL_SLOT_NAME}
      entry={activeEntry}
      entryId={entryId}
      fallback={fallback}
      onAbdicate={onAbdicate}
      onError={onEntryError}
    >
      <BridgedEntryHost
        entry={activeEntry}
        scope={scope}
        sessionId={sessionId}
        slots={slots}
        getSessionBinding={getSessionBinding}
        bindingCache={bindingCache}
        standardProps={standardProps}
        ownerProps={owner as unknown as Readonly<Record<string, unknown>>}
        locale={locale}
        localeRevision={localeRevision}
      />
    </BridgedSlotErrorBoundary>
  )
}

export { resolveSlotScope }
