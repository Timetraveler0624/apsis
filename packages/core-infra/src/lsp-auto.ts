/**
 * Zero-startup-blocking automatic PATH discovery for local stdio Language Servers
 * (`@apsis-ai/core-infra/lsp-auto`).
 *
 * Probes a curated, non-overlapping 8-language catalog concurrently in the background via
 * `ctx.subprocess.resolveExecutable`, selects the highest-priority available binary per
 * language group, and delegates actual LSP process lifecycle, workspace pooling, and
 * protocol handling to `@deepseek-ai/dsh-lsp-stdio` with per-server conflict isolation.
 *
 * - Never blocks synchronous Host startup;
 * - Missing binaries and probe timeouts silently record `'not-found'` / `'timeout'`;
 * - When a Cordis loader is mounted, waits in the background for initial loader entries
 *   to settle before registering built-in groups so manual `dsh-lsp-stdio` entries present
 *   at boot take precedence automatically (`LSP_CONFLICT` isolates ONLY the conflicting
 *   language group with zero `logger.error` or unhandled rejection noise);
 * - For live HMR overrides of an already-active built-in group, disable the overlapping
 *   group in `apsis-lsp-auto.disabledServers` first (or in the same patch update) so the
 *   built-in group releases its extensions cleanly;
 * - Exposes read-only introspection on `ctx.apsisLspAuto` and optionally registers the
 *   read-only `ApsisLspAuto` provider on `ctx.cordisInspect` when available.
 */

import { Context, type Fiber } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-fs'
import { LspError } from '@deepseek-ai/dsh-lsp'
import type {} from '@deepseek-ai/dsh-lsp'
import { apply as applyLspStdio, Config as LspStdioConfig } from '@deepseek-ai/dsh-lsp-stdio'
import type {} from '@deepseek-ai/dsh-subprocess'
import z from '@deepseek-ai/schemastery'

/** Cordis plugin name for loader diagnostics. */
export const name = 'apsis-lsp-auto'

/** Services required by this plugin (mutable array matching Cordis `Inject` contract). */
export const inject = ['fs', 'lsp', 'subprocess']

/** Default per-group executable probe & mount timeout in milliseconds. */
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000

/** Maximum safe 32-bit signed Node.js timer delay (`2^31 - 1` ms). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Host Cordis inspect provider id registered when `ctx.cordisInspect` is available. */
export const CORDIS_INSPECT_PROVIDER_ID = 'ApsisLspAuto' as const

/** One candidate language-server binary in priority order within a language group. */
export interface ApsisLspCandidate {
  readonly command: string
  readonly args: readonly string[]
}

/** One non-overlapping language group in the built-in auto-detection catalog. */
export interface ApsisLspCatalogGroup {
  readonly id: string
  readonly providerId: string
  readonly candidates: readonly ApsisLspCandidate[]
  readonly extensionToLanguage: Readonly<Record<string, string>>
}

/** Lifecycle status of a single built-in language group. */
export type ApsisLspServerStatus =
  | 'pending'
  | 'disabled'
  | 'not-found'
  | 'timeout'
  | 'active'
  | 'conflict'
  | 'error'

/** Read-only introspection record for one built-in language group. */
export interface ApsisLspServerRecord {
  readonly id: string
  readonly providerId: string
  readonly status: ApsisLspServerStatus
  readonly command?: string
  readonly executable?: string
  readonly args?: readonly string[]
  readonly extensions: readonly string[]
  readonly reason?: string
}

/** Read-only point-in-time snapshot exposed by `ctx.apsisLspAuto`. */
export interface ApsisLspAutoSnapshot {
  readonly enabled: boolean
  readonly settled: boolean
  readonly probeTimeoutMs: number
  readonly servers: readonly ApsisLspServerRecord[]
  readonly activeCount: number
}

/** Read-only introspection service provided on `ctx.apsisLspAuto`. */
export interface ApsisLspAutoService {
  readonly isDisposed: boolean
  getSnapshot(): ApsisLspAutoSnapshot
  ready(): Promise<ApsisLspAutoSnapshot>
}

/** Cordis FiberState numeric values (const enum in `@deepseek-ai/cordis` is erased at runtime). */
const FIBER_STATE_DISPOSED = 4
const FIBER_STATE_UNLOADING = 5

/** Package name of the official manual stdio LSP plugin checked for static extension reservations. */
const MANUAL_LSP_STDIO_PLUGIN_NAME = '@deepseek-ai/dsh-lsp-stdio'

/** Matches `@deepseek-ai/dsh-lsp`'s valid normalized leading-dot extension syntax. */
const EXTENSION_PATTERN = /^\.[^./\\]+$/

interface LoaderEntryOptionsLike {
  readonly id?: string
  readonly name?: string
  readonly config?: unknown
  readonly disabled?: unknown
  readonly group?: boolean | null
}

interface LoaderEntryParentLike {
  readonly ctx?: {
    readonly fiber?: {
      readonly entry?: LoaderEntryLike
    }
  }
}

interface LoaderEntryLike {
  readonly disabled?: boolean
  readonly options?: LoaderEntryOptionsLike
  readonly parent?: LoaderEntryParentLike
  readonly subgroup?: { readonly data?: readonly LoaderEntryOptionsLike[] }
  readonly _initTask?: Promise<unknown>
  readonly evaluate?: (expr: string) => unknown
  readonly fiber?: {
    readonly inject?: Readonly<Record<string, unknown>>
    readonly inertia?: Promise<unknown>
    readonly effectiveConfig?: unknown
    readonly config?: unknown
  }
}

interface LoaderLike {
  await?(): Promise<void>
  entries?(): Iterable<LoaderEntryLike>
}

interface CordisInspectMethodManifestLike {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
  readonly outputSchema: Record<string, unknown>
}

interface CordisInspectProviderRegistrationLike {
  readonly manifest: {
    readonly id: string
    readonly description: string
    readonly methods: readonly CordisInspectMethodManifestLike[]
  }
  query(
    method: string,
    input: unknown,
    context?: { readonly signal?: AbortSignal },
  ): Promise<ApsisLspAutoSnapshot>
}

interface CordisInspectServiceLike {
  register(registration: CordisInspectProviderRegistrationLike): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisLspAuto: ApsisLspAutoService
  }
}

function freezeGroup(group: ApsisLspCatalogGroup): ApsisLspCatalogGroup {
  return Object.freeze({
    id: group.id,
    providerId: group.providerId,
    candidates: Object.freeze(
      group.candidates.map(candidate =>
        Object.freeze({
          command: candidate.command,
          args: Object.freeze([...candidate.args]),
        }),
      ),
    ),
    extensionToLanguage: Object.freeze({ ...group.extensionToLanguage }),
  })
}

/**
 * Curated, strictly non-overlapping 8-language catalog.
 * Each group selects the FIRST available candidate in priority order so no two built-in
 * servers ever collide on file extensions.
 */
export const BUILTIN_LSP_CATALOG: readonly ApsisLspCatalogGroup[] = Object.freeze([
  freezeGroup({
    id: 'typescript',
    providerId: 'apsis-auto-typescript',
    candidates: [
      { command: 'vtsls', args: ['--stdio'] },
      { command: 'typescript-language-server', args: ['--stdio'] },
    ],
    extensionToLanguage: {
      '.ts': 'typescript',
      '.tsx': 'typescriptreact',
      '.mts': 'typescript',
      '.cts': 'typescript',
      '.js': 'javascript',
      '.jsx': 'javascriptreact',
      '.mjs': 'javascript',
      '.cjs': 'javascript',
    },
  }),
  freezeGroup({
    id: 'python',
    providerId: 'apsis-auto-python',
    candidates: [
      { command: 'basedpyright-langserver', args: ['--stdio'] },
      { command: 'pyright-langserver', args: ['--stdio'] },
      { command: 'pylsp', args: [] },
    ],
    extensionToLanguage: {
      '.py': 'python',
      '.pyi': 'python',
    },
  }),
  freezeGroup({
    id: 'rust',
    providerId: 'apsis-auto-rust',
    candidates: [{ command: 'rust-analyzer', args: [] }],
    extensionToLanguage: {
      '.rs': 'rust',
    },
  }),
  freezeGroup({
    id: 'go',
    providerId: 'apsis-auto-go',
    candidates: [{ command: 'gopls', args: [] }],
    extensionToLanguage: {
      '.go': 'go',
    },
  }),
  freezeGroup({
    id: 'cpp',
    providerId: 'apsis-auto-cpp',
    candidates: [{ command: 'clangd', args: [] }],
    extensionToLanguage: {
      '.c': 'c',
      '.h': 'cpp',
      '.cc': 'cpp',
      '.cpp': 'cpp',
      '.cxx': 'cpp',
      '.hh': 'cpp',
      '.hpp': 'cpp',
      '.hxx': 'cpp',
    },
  }),
  freezeGroup({
    id: 'lua',
    providerId: 'apsis-auto-lua',
    candidates: [{ command: 'lua-language-server', args: [] }],
    extensionToLanguage: {
      '.lua': 'lua',
    },
  }),
  freezeGroup({
    id: 'java',
    providerId: 'apsis-auto-java',
    candidates: [{ command: 'jdtls', args: [] }],
    extensionToLanguage: {
      '.java': 'java',
    },
  }),
  freezeGroup({
    id: 'zig',
    providerId: 'apsis-auto-zig',
    candidates: [{ command: 'zls', args: [] }],
    extensionToLanguage: {
      '.zig': 'zig',
    },
  }),
])

/** Plugin configuration for `@apsis-ai/core-infra/lsp-auto`. */
export interface Config {
  /** Enable background PATH detection (default `true`). */
  enabled?: boolean
  /** Group ids (e.g. `'typescript'`) or provider ids (`'apsis-auto-typescript'`) to skip. */
  disabledServers?: string[]
  /** Per-group probe & mount timeout budget in ms (positive integer <= `2_147_483_647`, default `5_000`). */
  probeTimeoutMs?: number
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  disabledServers: z.array(z.string()).default([]),
  probeTimeoutMs: z.number().max(MAX_TIMER_DELAY_MS).default(DEFAULT_PROBE_TIMEOUT_MS),
})

function assertProbeTimeoutMs(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `apsis-lsp-auto: probeTimeoutMs must be a positive integer no greater than ${String(MAX_TIMER_DELAY_MS)}`,
    )
  }
}

function normalizeDisabledServers(raw: readonly string[] | undefined): ReadonlySet<string> {
  const set = new Set<string>()
  if (!raw) return set
  for (const item of raw) {
    const normalized = item.trim().toLowerCase()
    if (normalized.length > 0) set.add(normalized)
  }
  return set
}

function isLspConflictError(error: unknown): boolean {
  if (error instanceof LspError && error.code === 'LSP_CONFLICT') return true
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'LSP_CONFLICT'
  )
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsExprNode(value: unknown): value is { readonly __jsExpr: string } {
  return (
    isPlainRecord(value) &&
    Object.prototype.hasOwnProperty.call(value, '__jsExpr') &&
    typeof value.__jsExpr === 'string'
  )
}

function resolveMaybeJsExpr(
  value: unknown,
  evaluateFn?: (expr: string) => unknown,
): { readonly resolved: boolean; readonly value: unknown } {
  if (!isJsExprNode(value)) {
    return { resolved: true, value }
  }
  if (typeof evaluateFn !== 'function') {
    return { resolved: false, value: undefined }
  }
  try {
    return { resolved: true, value: evaluateFn(value.__jsExpr) }
  } catch {
    return { resolved: false, value: undefined }
  }
}

function resolveDisabledFlag(
  rawDisabled: unknown,
  evaluateFn?: (expr: string) => unknown,
): boolean {
  const result = resolveMaybeJsExpr(rawDisabled, evaluateFn)
  return result.resolved ? Boolean(result.value) : false
}

/**
 * Determine whether a loader entry (including a group entry, whose own Cordis `entry.disabled`
 * getter returns `false` even when `options.disabled` is true!) or ANY of its owning ancestor
 * entries is disabled.
 */
function isEntryOrAncestorDisabled(entry: LoaderEntryLike): boolean {
  if (entry.options?.group !== true && entry.disabled === true) {
    return true
  }
  const visited = new Set<LoaderEntryLike>()
  let current: LoaderEntryLike | undefined = entry
  while (current !== undefined && !visited.has(current)) {
    visited.add(current)
    const evalFn =
      typeof current.evaluate === 'function' ? current.evaluate.bind(current) : undefined
    if (current.options?.group !== true && current.disabled === true) {
      return true
    }
    if (resolveDisabledFlag(current.options?.disabled, evalFn)) {
      return true
    }
    current = current.parent?.ctx?.fiber?.entry
  }
  return false
}

function normalizeExtension(rawExt: string): string | undefined {
  const trimmed = rawExt.trim().toLowerCase()
  if (trimmed.length === 0) return undefined
  const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`
  return EXTENSION_PATTERN.test(ext) ? ext : undefined
}

export interface ManualLspReservations {
  readonly extensions: ReadonlyMap<string, string>
  readonly providerIds: ReadonlyMap<string, string>
}

interface MutableManualLspReservations {
  readonly extensions: Map<string, string>
  readonly providerIds: Map<string, string>
}

function extractManualReservationsFromConfig(
  rawConfig: unknown,
  entryLabel: string,
  reserved: MutableManualLspReservations,
  evaluateFn?: (expr: string) => unknown,
): void {
  const configResult = resolveMaybeJsExpr(rawConfig, evaluateFn)
  if (!configResult.resolved || !isPlainRecord(configResult.value) || isJsExprNode(configResult.value)) {
    return
  }
  const serversResult = resolveMaybeJsExpr(configResult.value.servers, evaluateFn)
  if (
    !serversResult.resolved ||
    !isPlainRecord(serversResult.value) ||
    isJsExprNode(serversResult.value)
  ) {
    return
  }
  for (const [serverId, rawServerConfig] of Object.entries(serversResult.value)) {
    if (serverId === '__jsExpr') continue
    const trimmedServerId = serverId.trim()
    const sourceLabel = trimmedServerId.length > 0 ? `${entryLabel}:${trimmedServerId}` : entryLabel
    if (trimmedServerId.length > 0 && !reserved.providerIds.has(trimmedServerId)) {
      reserved.providerIds.set(trimmedServerId, sourceLabel)
    }
    const serverResult = resolveMaybeJsExpr(rawServerConfig, evaluateFn)
    if (
      !serverResult.resolved ||
      !isPlainRecord(serverResult.value) ||
      isJsExprNode(serverResult.value)
    ) {
      continue
    }
    const extMapResult = resolveMaybeJsExpr(serverResult.value.extensionToLanguage, evaluateFn)
    if (
      !extMapResult.resolved ||
      !isPlainRecord(extMapResult.value) ||
      isJsExprNode(extMapResult.value)
    ) {
      continue
    }
    for (const [rawExt, rawLanguageId] of Object.entries(extMapResult.value)) {
      if (rawExt === '__jsExpr') continue
      const langResult = resolveMaybeJsExpr(rawLanguageId, evaluateFn)
      if (langResult.resolved && typeof langResult.value === 'string' && langResult.value.trim().length === 0) {
        continue
      }
      const normalized = normalizeExtension(rawExt)
      if (normalized !== undefined && !reserved.extensions.has(normalized)) {
        reserved.extensions.set(normalized, sourceLabel)
      }
    }
  }
}

function visitUnresolvedRawGroupChildren(
  options: LoaderEntryOptionsLike | undefined,
  inheritedDisabled: boolean,
  resolvedOptionNodes: WeakSet<object>,
  visitedRawNodes: WeakSet<object>,
  reserved: MutableManualLspReservations,
  evaluateFn?: (expr: string) => unknown,
): void {
  if (!options || inheritedDisabled) return
  if (resolvedOptionNodes.has(options) || visitedRawNodes.has(options)) return
  visitedRawNodes.add(options)

  if (resolveDisabledFlag(options.disabled, evaluateFn)) {
    return
  }

  if (options.name === MANUAL_LSP_STDIO_PLUGIN_NAME) {
    const label =
      typeof options.id === 'string' && options.id.trim().length > 0
        ? options.id
        : MANUAL_LSP_STDIO_PLUGIN_NAME
    extractManualReservationsFromConfig(options.config, label, reserved, evaluateFn)
    return
  }

  if (options.group === true && Array.isArray(options.config)) {
    for (const child of options.config) {
      if (isPlainRecord(child)) {
        visitUnresolvedRawGroupChildren(
          child as LoaderEntryOptionsLike,
          false,
          resolvedOptionNodes,
          visitedRawNodes,
          reserved,
          evaluateFn,
        )
      }
    }
  }
}

/**
 * Inspect active/non-disabled Cordis loader entries for manual `@deepseek-ai/dsh-lsp-stdio`
 * configurations and return both reserved normalized extensions AND reserved provider IDs.
 *
 * Prioritizes real resolved `loader.entries()` (honoring inherited group `disabled` state and
 * using evaluated `fiber.effectiveConfig` / `fiber.config` exclusively when present without
 * re-evaluating raw expressions) before falling back strictly to unresolved raw descendants of
 * active groups.
 */
export function collectManualLspReservations(ctx: Context): ManualLspReservations {
  const reserved: MutableManualLspReservations = {
    extensions: new Map<string, string>(),
    providerIds: new Map<string, string>(),
  }
  const loader = (
    ctx[Context.root] as unknown as {
      get?(key: string, strict?: boolean): LoaderLike | undefined
    }
  ).get?.('loader', false)
  if (!loader || typeof loader.entries !== 'function') return reserved

  try {
    const allEntries = [...loader.entries()]
    const resolvedOptionNodes = new WeakSet<object>()
    for (const entry of allEntries) {
      if (entry.options && typeof entry.options === 'object') {
        resolvedOptionNodes.add(entry.options)
      }
    }

    // Pass 1: Authoritative resolved loader entries (effective inherited disabled state + evaluated config).
    for (const entry of allEntries) {
      if (entry.options?.group === true) continue
      if (isEntryOrAncestorDisabled(entry)) continue
      if (entry.options?.name !== MANUAL_LSP_STDIO_PLUGIN_NAME) continue

      const label =
        typeof entry.options.id === 'string' && entry.options.id.trim().length > 0
          ? entry.options.id
          : MANUAL_LSP_STDIO_PLUGIN_NAME

      // R4-#12: Use mounted fiber's evaluated config EXCLUSIVELY when available; never re-evaluate
      // raw options for an already-mounted entry (prevents non-idempotent `!!js` side effects/drift).
      const evaluatedConfig = entry.fiber?.effectiveConfig ?? entry.fiber?.config
      if (evaluatedConfig !== undefined) {
        extractManualReservationsFromConfig(evaluatedConfig, label, reserved)
      } else {
        const evalFn =
          typeof entry.evaluate === 'function' ? entry.evaluate.bind(entry) : undefined
        extractManualReservationsFromConfig(entry.options.config, label, reserved, evalFn)
      }
    }

    // Pass 2: Fallback strictly for unresolved descendants of effectively-active groups.
    const visitedRawNodes = new WeakSet<object>()
    for (const entry of allEntries) {
      const isGroup = entry.options?.group === true || entry.subgroup?.data !== undefined
      if (!isGroup) continue
      if (isEntryOrAncestorDisabled(entry)) continue

      const evalFn =
        typeof entry.evaluate === 'function' ? entry.evaluate.bind(entry) : undefined
      const rawChildren: readonly unknown[] = [
        ...(Array.isArray(entry.options?.config) ? entry.options.config : []),
        ...(Array.isArray(entry.subgroup?.data) ? entry.subgroup.data : []),
      ]
      for (const child of rawChildren) {
        if (isPlainRecord(child)) {
          visitUnresolvedRawGroupChildren(
            child as LoaderEntryOptionsLike,
            false,
            resolvedOptionNodes,
            visitedRawNodes,
            reserved,
            evalFn,
          )
        }
      }
    }
  } catch {
    // Best-effort static reservation lookup; runtime LSP_CONFLICT isolation remains the fallback.
  }
  return reserved
}

/**
 * Inspect active/non-disabled Cordis loader entries for manual `@deepseek-ai/dsh-lsp-stdio`
 * configurations and return a map of normalized leading-dot extension -> source label.
 */
export function collectManualLspExtensions(ctx: Context): ReadonlyMap<string, string> {
  return collectManualLspReservations(ctx).extensions
}

type ManualReservationConflict =
  | { readonly kind: 'providerId'; readonly providerId: string; readonly source: string }
  | { readonly kind: 'extension'; readonly ext: string; readonly source: string }

function findManualReservationConflict(
  group: ApsisLspCatalogGroup,
  reservations: ManualLspReservations,
): ManualReservationConflict | undefined {
  const providerSource = reservations.providerIds.get(group.providerId)
  if (providerSource !== undefined) {
    return { kind: 'providerId', providerId: group.providerId, source: providerSource }
  }
  for (const rawExt of Object.keys(group.extensionToLanguage)) {
    const ext = normalizeExtension(rawExt)
    if (ext === undefined) continue
    const source = reservations.extensions.get(ext)
    if (source !== undefined) {
      return { kind: 'extension', ext, source }
    }
  }
  return undefined
}

function formatManualConflictReason(conflict: ManualReservationConflict): string {
  return conflict.kind === 'providerId'
    ? `provider id "${conflict.providerId}" is reserved by manual ${MANUAL_LSP_STDIO_PLUGIN_NAME} configuration (${conflict.source})`
    : `extension "${conflict.ext}" is reserved by manual ${MANUAL_LSP_STDIO_PLUGIN_NAME} configuration (${conflict.source})`
}

/**
 * Race a promise against an `AbortSignal` so even a non-cooperative provider cannot
 * outlive a probe timeout or plugin disposal; attaches a no-op catch to prevent
 * unhandled rejections from late settlement.
 */
function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(signal.reason ?? new Error('Aborted'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void promise.catch(() => {})
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function freezeRecord(record: ApsisLspServerRecord): ApsisLspServerRecord {
  return Object.freeze({
    id: record.id,
    providerId: record.providerId,
    status: record.status,
    extensions: Object.freeze([...record.extensions]),
    ...(record.command !== undefined ? { command: record.command } : {}),
    ...(record.executable !== undefined ? { executable: record.executable } : {}),
    ...(record.args !== undefined ? { args: Object.freeze([...record.args]) } : {}),
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
  })
}

function createGuardedLspStdioContext(
  childCtx: Context,
  resolvedExecutable: string,
  probeSignal: AbortSignal,
  isDisposing: () => boolean,
): Context {
  const realSubprocess = childCtx.subprocess
  const guardedSubprocess = new Proxy(realSubprocess, {
    get(target, prop) {
      if (prop === 'resolveExecutable') {
        return async (
          command: string,
          env?: Readonly<Record<string, string>>,
          signal?: AbortSignal,
        ): Promise<string> => {
          if (isDisposing()) {
            throw new Error('apsis-lsp-auto disposed')
          }
          const combinedSignal =
            signal === undefined ? probeSignal : AbortSignal.any([signal, probeSignal])
          combinedSignal.throwIfAborted()
          // Short-circuit the already-resolved executable path so dsh-lsp-stdio does not perform
          // a redundant unbounded second filesystem/PATH lookup during mount.
          if (command === resolvedExecutable) {
            return resolvedExecutable
          }
          return raceWithSignal(
            target.resolveExecutable(command, env, combinedSignal),
            combinedSignal,
          )
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })

  const realLsp = childCtx.lsp
  const guardedLsp = new Proxy(realLsp, {
    get(target, prop) {
      if (prop === 'registerProvider') {
        return (provider: Parameters<typeof realLsp.registerProvider>[0]) => {
          if (isDisposing()) {
            throw new Error('apsis-lsp-auto disposed')
          }
          probeSignal.throwIfAborted()
          return target.registerProvider(provider)
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })

  return new Proxy(childCtx, {
    get(target, prop) {
      if (prop === 'subprocess') return guardedSubprocess
      if (prop === 'lsp') return guardedLsp
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
    },
  })
}

function createInspectProvider(
  service: ApsisLspAutoService,
): CordisInspectProviderRegistrationLike {
  return {
    manifest: {
      id: CORDIS_INSPECT_PROVIDER_ID,
      description:
        'Read-only status snapshot of Apsis automatic PATH LSP discovery (active, skipped, disabled, conflicted, and timed-out language groups).',
      methods: [
        {
          name: 'snapshot',
          description: 'Return the current or settled auto-LSP discovery snapshot.',
          inputSchema: {
            type: 'object',
            properties: {
              wait: {
                type: 'boolean',
                description: 'When true, await initial probe completion before returning.',
              },
            },
            additionalProperties: false,
          },
          outputSchema: {
            description: 'ApsisLspAutoSnapshot JSON object.',
          },
        },
      ],
    },
    async query(method, input, context) {
      if (method !== 'snapshot') {
        throw new Error(`unknown ${CORDIS_INSPECT_PROVIDER_ID} inspect method "${method}"`)
      }
      const shouldWait =
        typeof input === 'object' &&
        input !== null &&
        !Array.isArray(input) &&
        (input as { readonly wait?: unknown }).wait === true
      if (!shouldWait) {
        return service.getSnapshot()
      }
      if (context?.signal !== undefined) {
        return await raceWithSignal(service.ready(), context.signal)
      }
      return await service.ready()
    },
  }
}

export function apply(ctx: Context, config: Config = {}): void {
  const enabled = config.enabled ?? true
  const probeTimeoutMs = config.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  assertProbeTimeoutMs(probeTimeoutMs)
  const disabledSet = normalizeDisabledServers(config.disabledServers)

  let disposed = false
  let settled = !enabled
  const lifetime = new AbortController()
  const activeChildFibers = new Set<Fiber>()
  const records = new Map<string, ApsisLspServerRecord>()

  const isDisposing = (): boolean =>
    disposed ||
    lifetime.signal.aborted ||
    ctx.fiber.uid === null ||
    ctx.fiber.state === FIBER_STATE_UNLOADING ||
    ctx.fiber.state === FIBER_STATE_DISPOSED

  const beginDispose = (): void => {
    if (disposed) return
    disposed = true
    if (!lifetime.signal.aborted) {
      lifetime.abort(new Error('apsis-lsp-auto disposed'))
    }
    for (const fiber of [...activeChildFibers]) {
      activeChildFibers.delete(fiber)
      void Promise.resolve(fiber.dispose()).catch(() => {})
    }
  }

  // Cancel in-flight probes immediately when this fiber enters disposal/unload — BEFORE Cordis
  // waits for dependent fibers (which may await `ctx.apsisLspAuto.ready()` during their own teardown).
  const stopPluginDisposeListener = ctx.on('internal/plugin', fiber => {
    if (fiber === ctx.fiber && fiber.uid === null) {
      beginDispose()
    }
  })
  const stopStatusDisposeListener = ctx.on('internal/status', fiber => {
    if (
      fiber === ctx.fiber &&
      (fiber.uid === null ||
        fiber.state === FIBER_STATE_UNLOADING ||
        fiber.state === FIBER_STATE_DISPOSED)
    ) {
      beginDispose()
    }
  })

  for (const group of BUILTIN_LSP_CATALOG) {
    const isGroupDisabled =
      !enabled ||
      disabledSet.has(group.id.toLowerCase()) ||
      disabledSet.has(group.providerId.toLowerCase())
    records.set(
      group.id,
      freezeRecord({
        id: group.id,
        providerId: group.providerId,
        status: isGroupDisabled ? 'disabled' : 'pending',
        extensions: Object.keys(group.extensionToLanguage),
      }),
    )
  }

  const buildSnapshot = (): ApsisLspAutoSnapshot => {
    const servers: ApsisLspServerRecord[] = []
    let activeCount = 0
    for (const group of BUILTIN_LSP_CATALOG) {
      const rec = records.get(group.id)!
      servers.push(rec)
      if (rec.status === 'active') activeCount += 1
    }
    return Object.freeze({
      enabled,
      settled,
      probeTimeoutMs,
      servers: Object.freeze(servers),
      activeCount,
    })
  }

  const setRecord = (record: ApsisLspServerRecord): void => {
    if (disposed) return
    records.set(record.id, freezeRecord(record))
  }

  const disposeChildFiberBestEffort = async (fiber: Fiber | undefined): Promise<void> => {
    if (fiber === undefined) return
    activeChildFibers.delete(fiber)
    try {
      await Promise.resolve(fiber.dispose())
    } catch {
      // Parent disposal may have already torn down this child fiber.
    }
  }

  const mountDetectedServer = async (
    group: ApsisLspCatalogGroup,
    candidate: ApsisLspCandidate,
    resolvedExecutable: string,
    probeSignal: AbortSignal,
    timeoutSignal: AbortSignal,
  ): Promise<void> => {
    if (isDisposing()) return
    if (timeoutSignal.aborted) {
      setRecord({
        id: group.id,
        providerId: group.providerId,
        status: 'timeout',
        extensions: Object.keys(group.extensionToLanguage),
      })
      return
    }

    // Re-check static manual `@deepseek-ai/dsh-lsp-stdio` reservations (extensions & provider IDs)
    // right before mounting so slow manual entries always win deterministically.
    const manualConflict = findManualReservationConflict(group, collectManualLspReservations(ctx))
    if (manualConflict !== undefined) {
      setRecord({
        id: group.id,
        providerId: group.providerId,
        status: 'conflict',
        command: candidate.command,
        executable: resolvedExecutable,
        args: candidate.args,
        extensions: Object.keys(group.extensionToLanguage),
        reason: formatManualConflictReason(manualConflict),
      })
      return
    }

    const resolvedStdioConfig = LspStdioConfig({
      servers: {
        [group.providerId]: {
          command: resolvedExecutable,
          args: [...candidate.args],
          extensionToLanguage: { ...group.extensionToLanguage },
          initializationOptions: null,
          configuration: null,
        },
      },
    })

    const mountResult: {
      outcome: 'active' | 'conflict' | 'timeout' | 'error' | 'aborted'
      failureReason?: string
    } = {
      outcome: 'error',
    }
    let childFiber: Fiber | undefined

    try {
      // Mount each server inside its own isolated child fiber whose apply() catches
      // LSP_CONFLICT before Cordis's Fiber._reload() can emit logger.error noise.
      const mounted = ctx.plugin({
        name: `apsis-lsp-auto:${group.id}`,
        apply: async (childCtx: Context) => {
          if (isDisposing()) {
            mountResult.outcome = 'aborted'
            return
          }
          if (timeoutSignal.aborted) {
            mountResult.outcome = 'timeout'
            return
          }
          try {
            const guardedCtx = createGuardedLspStdioContext(
              childCtx,
              resolvedExecutable,
              probeSignal,
              isDisposing,
            )
            await raceWithSignal(applyLspStdio(guardedCtx, resolvedStdioConfig), probeSignal)
            if (isDisposing()) {
              mountResult.outcome = 'aborted'
              return
            }
            if (timeoutSignal.aborted) {
              mountResult.outcome = 'timeout'
              return
            }
            mountResult.outcome = 'active'
          } catch (error: unknown) {
            if (isDisposing()) {
              mountResult.outcome = 'aborted'
              return
            }
            if (timeoutSignal.aborted) {
              mountResult.outcome = 'timeout'
              return
            }
            if (isLspConflictError(error)) {
              mountResult.outcome = 'conflict'
              mountResult.failureReason = errorMessageOf(error)
              return
            }
            mountResult.outcome = 'error'
            mountResult.failureReason = errorMessageOf(error)
            return
          }
        },
      })
      childFiber = mounted
      activeChildFibers.add(mounted)
      await raceWithSignal(Promise.resolve(mounted), probeSignal)
    } catch (error: unknown) {
      if (isDisposing()) {
        mountResult.outcome = 'aborted'
      } else if (timeoutSignal.aborted) {
        mountResult.outcome = 'timeout'
      } else if (isLspConflictError(error)) {
        mountResult.outcome = 'conflict'
        mountResult.failureReason = errorMessageOf(error)
      } else {
        mountResult.outcome = 'error'
        mountResult.failureReason = errorMessageOf(error)
      }
    }

    if (
      mountResult.outcome !== 'active' ||
      isDisposing() ||
      timeoutSignal.aborted
    ) {
      // Tear down the non-active/aborted/timed-out child fiber immediately so late
      // completions can never leak a route onto `ctx.lsp`.
      if (isDisposing()) {
        void disposeChildFiberBestEffort(childFiber)
        return
      }
      await disposeChildFiberBestEffort(childFiber)
      if (isDisposing()) return
      if (mountResult.outcome === 'timeout' || timeoutSignal.aborted) {
        setRecord({
          id: group.id,
          providerId: group.providerId,
          status: 'timeout',
          extensions: Object.keys(group.extensionToLanguage),
        })
        return
      }
      setRecord({
        id: group.id,
        providerId: group.providerId,
        status: mountResult.outcome === 'conflict' ? 'conflict' : 'error',
        command: candidate.command,
        executable: resolvedExecutable,
        args: candidate.args,
        extensions: Object.keys(group.extensionToLanguage),
        ...(mountResult.failureReason !== undefined ? { reason: mountResult.failureReason } : {}),
      })
      return
    }

    setRecord({
      id: group.id,
      providerId: group.providerId,
      status: 'active',
      command: candidate.command,
      executable: resolvedExecutable,
      args: candidate.args,
      extensions: Object.keys(group.extensionToLanguage),
    })
  }

  const probeGroup = async (
    group: ApsisLspCatalogGroup,
    initialManualReservations: ManualLspReservations,
  ): Promise<void> => {
    if (records.get(group.id)?.status === 'disabled') return
    if (isDisposing()) return

    // Skip immediately when any extension or provider id of this group is statically reserved by a
    // configured manual `@deepseek-ai/dsh-lsp-stdio` entry in `loader.entries`.
    const initialManualConflict = findManualReservationConflict(group, initialManualReservations)
    if (initialManualConflict !== undefined) {
      setRecord({
        id: group.id,
        providerId: group.providerId,
        status: 'conflict',
        extensions: Object.keys(group.extensionToLanguage),
        reason: formatManualConflictReason(initialManualConflict),
      })
      return
    }

    const timeoutController = new AbortController()
    const timeoutError = new Error(`probe timed out after ${String(probeTimeoutMs)}ms`)
    timeoutError.name = 'TimeoutError'
    const timer = setTimeout(() => {
      timeoutController.abort(timeoutError)
    }, probeTimeoutMs)
    timer.unref?.()

    const probeSignal = AbortSignal.any([lifetime.signal, timeoutController.signal])

    try {
      let matchedCandidate: ApsisLspCandidate | undefined
      let resolvedExecutable: string | undefined
      let timedOut = false

      for (const candidate of group.candidates) {
        if (isDisposing()) return
        if (timeoutController.signal.aborted) {
          timedOut = true
          break
        }
        try {
          const candidatePath = await raceWithSignal(
            ctx.subprocess.resolveExecutable(candidate.command, {}, probeSignal),
            probeSignal,
          )
          if (isDisposing()) return
          if (timeoutController.signal.aborted) {
            timedOut = true
            break
          }
          if (typeof candidatePath === 'string' && candidatePath.trim().length > 0) {
            matchedCandidate = candidate
            resolvedExecutable = candidatePath
            break
          }
        } catch {
          if (isDisposing()) return
          if (timeoutController.signal.aborted) {
            timedOut = true
            break
          }
          // Missing binary for this candidate; silently fall through to the next priority entry.
        }
      }

      if (isDisposing()) return

      if (matchedCandidate === undefined || resolvedExecutable === undefined) {
        setRecord({
          id: group.id,
          providerId: group.providerId,
          status: timedOut ? 'timeout' : 'not-found',
          extensions: Object.keys(group.extensionToLanguage),
        })
        return
      }

      // Keep the group timeout active across child mounting as well so a slow mount can
      // never escape `probeTimeoutMs`.
      await mountDetectedServer(
        group,
        matchedCandidate,
        resolvedExecutable,
        probeSignal,
        timeoutController.signal,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  const waitForInitialLoaderSettlement = async (): Promise<void> => {
    // Yield past `apsis-lsp-auto`'s own synchronous `apply()` and Fiber `_reload()` completion so
    // initial loader settlement cannot observe this plugin's own startup inertia.
    await Promise.resolve()
    await Promise.resolve()
    if (isDisposing()) return

    const loader = (
      ctx[Context.root] as unknown as {
        get?(key: string, strict?: boolean): LoaderLike | undefined
      }
    ).get?.('loader', false)
    if (!loader || (typeof loader.await !== 'function' && typeof loader.entries !== 'function')) {
      return
    }

    const waitTimeoutController = new AbortController()
    const waitTimer = setTimeout(() => {
      waitTimeoutController.abort(new Error('loader settlement wait timed out'))
    }, probeTimeoutMs)
    waitTimer.unref?.()
    const waitSignal = AbortSignal.any([lifetime.signal, waitTimeoutController.signal])

    try {
      if (typeof loader.entries === 'function') {
        // Wait for sibling entries (e.g. manual `dsh-lsp-stdio` rows) while excluding our own
        // fiber and any entry injecting `apsisLspAuto` (which might await `ready()`).
        for (;;) {
          if (waitSignal.aborted) return
          const tasks: Promise<unknown>[] = []
          for (const entry of loader.entries()) {
            const entryFiber = entry.fiber
            if (entryFiber === (ctx.fiber as unknown)) continue
            if (entryFiber?.inject && Object.hasOwn(entryFiber.inject, 'apsisLspAuto')) continue
            const task = entry._initTask ?? entryFiber?.inertia
            if (task) tasks.push(task)
          }
          if (tasks.length === 0) break
          await raceWithSignal(Promise.allSettled(tasks), waitSignal)
        }
      } else if (typeof loader.await === 'function') {
        await raceWithSignal(loader.await(), waitSignal)
      }
    } catch {
      // Disposal abort, wait timeout, or loader error must not prevent clean probe shutdown/progress.
    } finally {
      clearTimeout(waitTimer)
    }
  }

  const probePass: Promise<void> = enabled
    ? (async () => {
        await waitForInitialLoaderSettlement()
        if (isDisposing()) return
        const manualReservations = collectManualLspReservations(ctx)
        await Promise.all(BUILTIN_LSP_CATALOG.map(group => probeGroup(group, manualReservations)))
        if (!isDisposing()) settled = true
      })().catch(() => {
        // Every per-group failure is isolated; keep the background pass rejection-free.
        if (!isDisposing()) settled = true
      })
    : Promise.resolve()

  const service: ApsisLspAutoService = {
    get isDisposed(): boolean {
      return isDisposing()
    },
    getSnapshot: buildSnapshot,
    async ready(): Promise<ApsisLspAutoSnapshot> {
      await probePass
      return buildSnapshot()
    },
  }

  ctx.provide('apsisLspAuto', service)

  // Strictly optional Host Cordis inspect registration (no-op when `cordisInspect` is absent).
  const inspectProvider = createInspectProvider(service)
  ctx.inject(['cordisInspect'], inspectCtx => {
    const inspectService = (
      inspectCtx as unknown as { readonly cordisInspect?: CordisInspectServiceLike }
    ).cordisInspect
    if (!inspectService || typeof inspectService.register !== 'function') return
    inspectCtx.effect(
      () => inspectService.register(inspectProvider),
      'apsis-lsp-auto.inspect',
    )
  })

  ctx.effect(() => async () => {
    stopPluginDisposeListener()
    stopStatusDisposeListener()
    beginDispose()
    const fibers = [...activeChildFibers]
    activeChildFibers.clear()
    await Promise.allSettled(fibers.map(fiber => Promise.resolve(fiber.dispose())))
    await probePass
  }, 'apsis-lsp-auto.lifecycle')
}

export default {
  name,
  inject,
  Config,
  apply,
}
