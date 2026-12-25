import { readFile, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { isMap, isScalar, isSeq, parseDocument, Scalar, type Document, type ScalarTag } from 'yaml'
import { ApsisFileLockTimeoutError, withFileLock, writeUtf8Atomic } from './fs-atomic.js'
import {
  createApsisActionHandler,
  createApsisSnapshotHandler,
  enforceApsisAuth,
  sendApsisJson,
} from './http-action.js'
import type { ApsisUiMode, ApsisUiModeStatus, ApsisUiModeSwitchResult, SetUiModeActionRequest } from './types.js'

export const APSIS_UI_MODE_PATH = '/api/apsis/ui-mode'
export const NATIVE_UI_PLUGIN_ID = 'ui-layout'
export const NATIVE_UI_PLUGIN_NAME = '@deepseek-ai/dsh-client-ui-layout'
export const APSIS_UI_PLUGIN_ID = 'apsis-ui-shell'
export const APSIS_UI_PLUGIN_NAME = '@apsis-ai/ui-shell'

/**
 * Custom YAML tag preserving DSH `!!js` expressions during comment-preserving round-trips
 * (matching `@deepseek-ai/dsh-plugin-manager` and `@deepseek-ai/dsh-config-editor` in DSH 0.2.2-rc.3).
 */
const DSH_JS_YAML_TAG: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  resolve: (value: string) => value,
}

export class UiModeError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = 'UiModeError'
    this.statusCode = statusCode
    this.code = code
  }
}

/** Structural slice of DSH `profileContext` service (`@deepseek-ai/dsh-app-boot@0.3.0-rc.5`). */
export interface ProfileContextLike {
  readonly name?: string
  readonly dir: string
  readonly patchPath: string
  readonly home?: string
  /** DSH >= 0.2.2-rc.3: command-line `--patch` overlay file paths on disk, re-read on every composition. */
  readonly overlayPaths?: readonly string[]
  /** Legacy pre-0.2.2-rc.3 parsed overlays (retained only as optional fallback for callers/tests). */
  readonly overlays?: readonly Record<string, unknown>[]
}

/** Structural slice of `Hmr.reconcileProfile` result (`@deepseek-ai/dsh-hmr@0.2.2-rc.3`). */
export interface HmrReconcileResult {
  readonly warnings: readonly string[]
  readonly pending?: readonly { readonly url: string; readonly reason: string }[]
  readonly restartReason?: string
}

/** Structural slice of DSH `hmr` service (`@deepseek-ai/dsh-hmr@0.2.2-rc.3`). */
export interface HmrServiceLike {
  runExclusive<T>(operation: () => Promise<T>): Promise<T>
  reconcileProfile(requiredIds?: readonly string[]): Promise<HmrReconcileResult>
}

/** Structural slice of a Cordis Loader entry (`@deepseek-ai/cordis-plugin-loader`). */
export interface LoaderEntryLike {
  readonly id?: string
  readonly disabled?: boolean
  readonly options?: {
    readonly id?: string
    readonly name?: string
    readonly disabled?: unknown
  }
  readonly parent?: {
    readonly tree?: {
      readonly ctx?: {
        readonly fiber?: {
          readonly entry?: {
            readonly id?: string
          }
        }
      }
    }
  }
  readonly fiber?: {
    readonly uid?: number | null
    readonly state?: number
  }
}

/** Structural slice of DSH `loader` service. */
export interface LoaderServiceLike {
  entries(): Iterable<LoaderEntryLike>
}

export interface PatchUiModeYamlResult {
  readonly content: string
  readonly changed: boolean
}

function parsePatchDocument(rawText: string): Document {
  const doc = parseDocument(rawText, { customTags: [DSH_JS_YAML_TAG] })
  const firstError = doc.errors[0]
  if (firstError !== undefined) {
    throw new UiModeError(
      500,
      'APSIS_UI_MODE_INVALID_PATCH',
      `Failed to parse profile cordis.patch.yml: ${firstError.message}`,
    )
  }
  return doc
}

function insertSequenceContainsId(node: unknown, targetId: string): boolean {
  if (!isSeq(node)) return false
  for (const row of node.items) {
    if (!isMap(row)) continue
    if (row.get('id') === targetId) return true
    if (row.get('group') === true && insertSequenceContainsId(row.get('config', true), targetId)) {
      return true
    }
  }
  return false
}

function findLastInsertIndex(doc: Document, targetId: string): number {
  if (!isSeq(doc.contents)) return -1
  const items = doc.contents.items
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (isMap(item) && item.has('insert') && insertSequenceContainsId(item.get('insert', true), targetId)) {
      return i
    }
  }
  return -1
}

function findLastOverrideIndex(
  doc: Document,
  targetId: string,
  expectedName: string,
): number {
  if (!isSeq(doc.contents)) return -1
  const items = doc.contents.items
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (!isMap(item) || item.has('insert')) continue
    if (doc.getIn([i, 'id']) !== targetId) continue
    const rowName = doc.getIn([i, 'name'])
    if (rowName !== undefined && rowName !== expectedName) continue
    return i
  }
  return -1
}

function upsertDisabledPatchEntry(
  doc: Document,
  targetId: string,
  expectedName: string,
  desiredDisabled: boolean,
): boolean {
  if (!isSeq(doc.contents)) {
    throw new UiModeError(500, 'APSIS_UI_MODE_INVALID_PATCH', 'Profile cordis.patch.yml must be a YAML sequence')
  }

  const lastInsertIdx = findLastInsertIndex(doc, targetId)
  const lastOverrideIdx = findLastOverrideIndex(doc, targetId, expectedName)

  if (lastOverrideIdx >= 0 && lastOverrideIdx > lastInsertIdx) {
    const existingNode = doc.getIn([lastOverrideIdx, 'disabled'], true)
    if (isScalar(existingNode) && !existingNode.tag && existingNode.value === desiredDisabled) {
      return false
    }
    const replacement = new Scalar(desiredDisabled)
    if (isScalar(existingNode) && existingNode.comment !== undefined) {
      replacement.comment = existingNode.comment
    }
    const targetMap = doc.contents.items[lastOverrideIdx]
    if (isMap(targetMap)) {
      targetMap.set('disabled', replacement)
    } else {
      doc.setIn([lastOverrideIdx, 'disabled'], replacement)
    }
    return true
  }

  doc.contents.flow = false
  doc.add(doc.createNode({ id: targetId, disabled: desiredDisabled }))
  return true
}

/**
 * Atomically update BOTH `ui-layout` and `apsis-ui-shell` `disabled` entries inside a profile
 * `cordis.patch.yml` document while preserving comments, unrelated rows, and `!!js` expressions.
 */
export function patchUiModeYaml(rawText: string, mode: ApsisUiMode): PatchUiModeYamlResult {
  const doc = parsePatchDocument(rawText)

  if (doc.contents === null) {
    const emptySeq = doc.createNode([])
    emptySeq.flow = false
    doc.contents = emptySeq
  } else if (!isSeq(doc.contents)) {
    throw new UiModeError(500, 'APSIS_UI_MODE_INVALID_PATCH', 'Profile cordis.patch.yml must be a YAML sequence')
  }

  const nativeDisabled = mode === 'apsis'
  const apsisDisabled = mode === 'native'

  const nativeChanged = upsertDisabledPatchEntry(doc, NATIVE_UI_PLUGIN_ID, NATIVE_UI_PLUGIN_NAME, nativeDisabled)
  const apsisChanged = upsertDisabledPatchEntry(doc, APSIS_UI_PLUGIN_ID, APSIS_UI_PLUGIN_NAME, apsisDisabled)

  if (!nativeChanged && !apsisChanged) {
    return { content: rawText, changed: false }
  }

  return { content: String(doc), changed: true }
}

function readLiteralDisabledFromYaml(
  doc: Document,
  targetId: string,
  expectedName: string,
): boolean | undefined {
  if (!isSeq(doc.contents)) return undefined
  const lastInsertIdx = findLastInsertIndex(doc, targetId)
  const lastOverrideIdx = findLastOverrideIndex(doc, targetId, expectedName)
  if (lastOverrideIdx < 0 || lastOverrideIdx < lastInsertIdx) return undefined
  const node = doc.getIn([lastOverrideIdx, 'disabled'], true)
  if (isScalar(node) && !node.tag && typeof node.value === 'boolean') {
    return node.value
  }
  return undefined
}

/**
 * Inspect whether a `cordis.patch.yml` document explicitly persists a complete UI mode pair.
 * Returns `'apsis'`, `'native'`, or `null` when unset/partial/inconsistent.
 */
export function readPersistedUiModeFromYaml(rawText: string): ApsisUiMode | null {
  try {
    const doc = parsePatchDocument(rawText)
    if (!isSeq(doc.contents)) return null
    const nativeDisabled = readLiteralDisabledFromYaml(doc, NATIVE_UI_PLUGIN_ID, NATIVE_UI_PLUGIN_NAME)
    const apsisDisabled = readLiteralDisabledFromYaml(doc, APSIS_UI_PLUGIN_ID, APSIS_UI_PLUGIN_NAME)
    if (nativeDisabled === true && apsisDisabled === false) return 'apsis'
    if (nativeDisabled === false && apsisDisabled === true) return 'native'
    return null
  } catch {
    return null
  }
}

function overlayInsertTouchesUiMode(rows: unknown): boolean {
  if (!Array.isArray(rows)) return false
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    if (rec.id === NATIVE_UI_PLUGIN_ID || rec.id === APSIS_UI_PLUGIN_ID) return true
    if (rec.group === true && overlayInsertTouchesUiMode(rec.config)) return true
  }
  return false
}

/**
 * Check whether parsed command-line `--patch` overlay entries explicitly override
 * `ui-layout` or `apsis-ui-shell` enablement.
 */
export function detectCliPatchOverride(overlays: readonly Record<string, unknown>[] | undefined): boolean {
  if (!Array.isArray(overlays) || overlays.length === 0) return false
  for (const patch of overlays) {
    if (!patch || typeof patch !== 'object') continue
    if (
      (patch.id === NATIVE_UI_PLUGIN_ID || patch.id === APSIS_UI_PLUGIN_ID) &&
      Object.prototype.hasOwnProperty.call(patch, 'disabled') &&
      patch.disabled !== undefined
    ) {
      return true
    }
    if (overlayInsertTouchesUiMode(patch.insert)) {
      return true
    }
  }
  return false
}

/**
 * Check whether any command-line `--patch` overlay file on disk (`profileContext.overlayPaths`)
 * explicitly overrides `ui-layout` or `apsis-ui-shell` enablement.
 */
export async function detectCliPatchOverrideFromPaths(
  overlayPaths: readonly string[] | undefined,
): Promise<boolean> {
  if (!Array.isArray(overlayPaths) || overlayPaths.length === 0) return false
  for (const overlayPath of overlayPaths) {
    if (typeof overlayPath !== 'string' || overlayPath.length === 0) continue
    try {
      const text = await readFile(overlayPath, 'utf8')
      const doc = parseDocument(text, { customTags: [DSH_JS_YAML_TAG] })
      if (doc.errors.length > 0) continue
      const parsed: unknown = doc.toJS()
      if (Array.isArray(parsed) && detectCliPatchOverride(parsed as readonly Record<string, unknown>[])) {
        return true
      }
    } catch {
      // Ignore missing or unreadable overlay files when computing advisory status
    }
  }
  return false
}

async function detectCliPatchOverrideFromProfile(
  profile: ProfileContextLike | undefined,
): Promise<boolean> {
  if (!profile) return false
  if (await detectCliPatchOverrideFromPaths(profile.overlayPaths)) {
    return true
  }
  return detectCliPatchOverride(profile.overlays)
}

interface LiveUiModeInspection {
  readonly mode: ApsisUiMode | null
  readonly nativeEnabled: boolean | null
  readonly apsisEnabled: boolean | null
}

function isLoaderEntryEnabled(entry: LoaderEntryLike): boolean {
  try {
    if (typeof entry.disabled === 'boolean') return !entry.disabled
    if (typeof entry.options?.disabled === 'boolean') return !entry.options.disabled
    return true
  } catch {
    return false
  }
}

function findRootProfileEntry(
  entries: readonly LoaderEntryLike[],
  id: string,
  expectedModuleName: string,
): LoaderEntryLike | undefined {
  const matching = entries.filter(entry => entry.options?.id === id)
  if (matching.length === 0) return undefined
  const rootIncluded = matching.filter(entry => entry.parent?.tree?.ctx?.fiber?.entry?.id === 'include')
  const pool = rootIncluded.length > 0 ? rootIncluded : matching
  return pool.find(entry => entry.options?.name === expectedModuleName) ?? pool[0]
}

function inspectLiveUiMode(loader: LoaderServiceLike | undefined): LiveUiModeInspection {
  if (!loader || typeof loader.entries !== 'function') {
    return { mode: null, nativeEnabled: null, apsisEnabled: null }
  }
  const entries = [...loader.entries()]
  const nativeEntry = findRootProfileEntry(entries, NATIVE_UI_PLUGIN_ID, NATIVE_UI_PLUGIN_NAME)
  const apsisEntry = findRootProfileEntry(entries, APSIS_UI_PLUGIN_ID, APSIS_UI_PLUGIN_NAME)
  const nativeEnabled = nativeEntry !== undefined ? isLoaderEntryEnabled(nativeEntry) : null
  const apsisEnabled = apsisEntry !== undefined ? isLoaderEntryEnabled(apsisEntry) : null

  if (apsisEnabled === true && nativeEnabled !== true) {
    return { mode: 'apsis', nativeEnabled, apsisEnabled }
  }
  if (nativeEnabled === true && apsisEnabled !== true) {
    return { mode: 'native', nativeEnabled, apsisEnabled }
  }
  return { mode: null, nativeEnabled, apsisEnabled }
}

function isLiveStateExactMatch(live: LiveUiModeInspection, mode: ApsisUiMode): boolean {
  if (live.nativeEnabled === null && live.apsisEnabled === null) return false
  if (mode === 'apsis') {
    return live.apsisEnabled === true && live.nativeEnabled !== true
  }
  return live.nativeEnabled === true && live.apsisEnabled !== true
}

function hasUsableHmr(hmr: HmrServiceLike | undefined): hmr is HmrServiceLike {
  return Boolean(
    hmr &&
      typeof hmr.runExclusive === 'function' &&
      typeof hmr.reconcileProfile === 'function',
  )
}

function hasUsableProfileContext(profile: ProfileContextLike | undefined): profile is ProfileContextLike {
  return Boolean(
    profile &&
      typeof profile.dir === 'string' &&
      profile.dir.length > 0 &&
      typeof profile.patchPath === 'string' &&
      profile.patchPath.length > 0,
  )
}

export interface CreateUiModeControllerOptions {
  readonly getProfileContext: () => ProfileContextLike | undefined
  readonly getHmr: () => HmrServiceLike | undefined
  readonly getLoader: () => LoaderServiceLike | undefined
  /** Maximum wait time for the `<profileDir>/package.json.lock` mutex in milliseconds. @default 10000 */
  readonly lockWaitMs?: number
  readonly onInternalError?: (err: unknown) => void
}

export interface UiModeController {
  getStatus(): Promise<ApsisUiModeStatus>
  setUiMode(mode: ApsisUiMode): Promise<ApsisUiModeSwitchResult>
}

async function readOptionalUtf8(filePath: string): Promise<{ existed: boolean; content: string }> {
  try {
    const content = await readFile(filePath, 'utf8')
    return { existed: true, content }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { existed: false, content: '' }
    }
    throw err
  }
}

/**
 * Create the atomic `ui-layout` <-> `apsis-ui-shell` mode switch controller.
 * Serializes disk edits and Cordis Loader recomposition with DSH's profile file lock
 * (`<profileDir>/package.json.lock`) and `hmr.runExclusive(...)`.
 */
export function createUiModeController(options: CreateUiModeControllerOptions): UiModeController {
  const { getProfileContext, getHmr, getLoader, lockWaitMs, onInternalError } = options

  const getStatus = async (): Promise<ApsisUiModeStatus> => {
    const profile = getProfileContext()
    const hmr = getHmr()
    const loader = getLoader()

    const hotSwitchAvailable = hasUsableProfileContext(profile) && hasUsableHmr(hmr)
    const overriddenByCliPatch = await detectCliPatchOverrideFromProfile(profile)

    const live = inspectLiveUiMode(loader)
    let mode: ApsisUiMode | null = live.mode

    if (mode === null && hasUsableProfileContext(profile)) {
      try {
        const file = await readOptionalUtf8(profile.patchPath)
        if (file.existed) {
          mode = readPersistedUiModeFromYaml(file.content)
        }
      } catch {
        // Fall back to default Apsis UI mode if patch file cannot be inspected
      }
    }

    return {
      ok: true,
      mode: mode ?? 'apsis',
      hotSwitchAvailable,
      overriddenByCliPatch,
    }
  }

  const setUiMode = async (mode: ApsisUiMode): Promise<ApsisUiModeSwitchResult> => {
    if (mode !== 'apsis' && mode !== 'native') {
      throw new UiModeError(400, 'APSIS_UI_MODE_INVALID', `Invalid UI mode "${String(mode)}"`)
    }

    const profile = getProfileContext()
    if (!hasUsableProfileContext(profile)) {
      throw new UiModeError(
        503,
        'APSIS_UI_MODE_NO_PROFILE',
        'Profile context is unavailable; cannot persist UI mode changes.',
      )
    }

    const lockTarget = join(profile.dir, 'package.json')
    const lockOpts = lockWaitMs === undefined ? undefined : { waitMs: lockWaitMs }

    // Acquire profile file lock OUTER and hmr.runExclusive INNER to match DSH plugin-manager's lock order.
    return withFileLock(
      lockTarget,
      async () => {
        const hmr = getHmr()
        const runCriticalSection = async (): Promise<ApsisUiModeSwitchResult> => {
          const loader = getLoader()
          const liveBefore = inspectLiveUiMode(loader)
          const liveMatchesBefore = isLiveStateExactMatch(liveBefore, mode)
          const overriddenByCliPatch = await detectCliPatchOverrideFromProfile(profile)

          const { existed: existedBefore, content: previousContent } = await readOptionalUtf8(profile.patchPath)
          const patched = patchUiModeYaml(existedBefore ? previousContent : '[]\n', mode)

          // Idempotent fast-path: both persisted patch AND live runtime already match the target mode.
          if (!patched.changed && (liveMatchesBefore || (!hasUsableHmr(hmr) && !loader))) {
            return {
              mode: liveBefore.mode ?? mode,
              requestedMode: mode,
              changed: false,
              hotSwitched: false,
              restartRequired: false,
              overriddenByCliPatch,
            }
          }

          // Without HMR, avoid unnecessary disk rewrite if patch already reflects the target mode.
          if (!hasUsableHmr(hmr)) {
            if (patched.changed) {
              await writeUtf8Atomic(profile.patchPath, patched.content, { mode: 0o600 })
            }
            return {
              mode,
              requestedMode: mode,
              changed: patched.changed,
              hotSwitched: false,
              restartRequired: true,
              overriddenByCliPatch,
            }
          }

          if (patched.changed) {
            await writeUtf8Atomic(profile.patchPath, patched.content, { mode: 0o600 })
          }

          const targetPluginId = mode === 'apsis' ? APSIS_UI_PLUGIN_ID : NATIVE_UI_PLUGIN_ID
          let reconcileResult: HmrReconcileResult
          try {
            reconcileResult = await hmr.reconcileProfile([targetPluginId])
          } catch (err) {
            let rollbackError: unknown
            try {
              if (patched.changed) {
                if (existedBefore) {
                  await writeUtf8Atomic(profile.patchPath, previousContent, { mode: 0o600 })
                } else {
                  await rm(profile.patchPath, { force: true })
                }
              }
              const rollbackRequiredIds =
                liveBefore.mode === 'apsis'
                  ? [APSIS_UI_PLUGIN_ID]
                  : liveBefore.mode === 'native'
                    ? [NATIVE_UI_PLUGIN_ID]
                    : []
              await hmr.reconcileProfile(rollbackRequiredIds)
            } catch (rbErr) {
              rollbackError = rbErr
              onInternalError?.(rbErr)
            }
            const detail = err instanceof Error ? err.message : String(err)
            const rbNote = rollbackError
              ? ` (rollback warning: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`
              : ''
            throw new UiModeError(
              500,
              'APSIS_UI_MODE_SWITCH_FAILED',
              `Failed to switch UI mode to "${mode}": ${detail}${rbNote}`,
            )
          }

          const restartRequired = Boolean(
            reconcileResult?.restartReason ||
              (Array.isArray(reconcileResult?.pending) && reconcileResult.pending.length > 0),
          )
          const liveAfter = inspectLiveUiMode(getLoader())
          const effectiveMode = liveAfter.mode ?? mode
          const hotSwitched = !restartRequired && effectiveMode === mode
          const warnings =
            Array.isArray(reconcileResult?.warnings) && reconcileResult.warnings.length > 0
              ? [...reconcileResult.warnings]
              : undefined

          return {
            mode: effectiveMode,
            requestedMode: mode,
            changed: patched.changed || liveBefore.mode !== effectiveMode,
            hotSwitched,
            restartRequired,
            overriddenByCliPatch,
            ...(warnings ? { warnings } : {}),
          }
        }

        return hasUsableHmr(hmr) ? hmr.runExclusive(runCriticalSection) : runCriticalSection()
      },
      lockOpts,
    )
  }

  return {
    getStatus,
    setUiMode,
  }
}

const SET_UI_MODE_ACTION_SCHEMAS = {
  setUiMode: z.object({
    action: z.const('setUiMode').required(),
    mode: z.union([z.const('apsis'), z.const('native')]).required(),
  }),
}

export interface MountUiModeWebRouteOptions {
  readonly webServer: WebServer
  readonly controller: UiModeController
  readonly rejectUnauthorized: (req: IncomingMessage) => number | undefined
  readonly onInternalError?: (err: unknown) => void
}

/**
 * Mount the authenticated `GET` + `POST` `/api/apsis/ui-mode` endpoint onto DSH `webServer`.
 * Enforces fail-closed Host authentication before inspecting methods or bodies.
 */
export function mountUiModeWebRoute(options: MountUiModeWebRouteOptions): () => void {
  const { webServer, controller, rejectUnauthorized, onInternalError } = options

  const getHandler = createApsisSnapshotHandler({
    rejectUnauthorized,
    getSnapshot: () => controller.getStatus(),
    ...(onInternalError ? { onInternalError } : {}),
  })

  const postHandler = createApsisActionHandler<SetUiModeActionRequest>({
    rejectUnauthorized,
    actionSchemas: SET_UI_MODE_ACTION_SCHEMAS,
    dispatch: payload => controller.setUiMode(payload.mode),
    mapError(err) {
      if (err instanceof UiModeError) {
        return { status: err.statusCode, code: err.code, message: err.message }
      }
      if (err instanceof ApsisFileLockTimeoutError) {
        return { status: 503, code: 'APSIS_UI_MODE_LOCK_TIMEOUT', message: err.message }
      }
      return undefined
    },
    ...(onInternalError ? { onInternalError } : {}),
  })

  return webServer.register({
    kind: 'exact',
    path: APSIS_UI_MODE_PATH,
    async handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const method = (req.method ?? 'GET').toUpperCase()
      if (method === 'GET') {
        await getHandler(req, res)
        return
      }
      if (method === 'POST') {
        await postHandler(req, res)
        return
      }
      if (!enforceApsisAuth(req, res, rejectUnauthorized)) return
      sendApsisJson(
        res,
        405,
        { ok: false, error: 'Method Not Allowed (expected GET, POST)' },
        { allow: 'GET, POST' },
      )
    },
  })
}
