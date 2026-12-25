import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { afterEach, describe, expect, it } from 'vitest'
import CoreInfraPlugin, {
  APSIS_UI_MODE_PATH,
  APSIS_UI_PLUGIN_ID,
  APSIS_UI_PLUGIN_NAME,
  ApsisFileLockTimeoutError,
  createUiModeController,
  detectCliPatchOverride,
  detectCliPatchOverrideFromPaths,
  mountUiModeWebRoute,
  NATIVE_UI_PLUGIN_ID,
  NATIVE_UI_PLUGIN_NAME,
  patchUiModeYaml,
  readPersistedUiModeFromYaml,
  UiModeError,
  withFileLock,
  writeUtf8Atomic,
  type HmrServiceLike,
  type LoaderEntryLike,
  type LoaderServiceLike,
  type ProfileContextLike,
} from '../src/index.js'

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

interface MockShellState {
  nativeDisabled: boolean
  apsisDisabled: boolean
}

function createMockLoader(state: MockShellState): LoaderServiceLike {
  const rootParent = {
    tree: {
      ctx: {
        fiber: {
          entry: { id: 'include' },
        },
      },
    },
  }
  return {
    entries(): LoaderEntryLike[] {
      return [
        {
          id: `include:${NATIVE_UI_PLUGIN_ID}`,
          disabled: state.nativeDisabled,
          options: { id: NATIVE_UI_PLUGIN_ID, name: NATIVE_UI_PLUGIN_NAME, disabled: state.nativeDisabled },
          parent: rootParent,
          fiber: { uid: state.nativeDisabled ? null : 1, state: state.nativeDisabled ? 4 : 2 },
        },
        {
          id: `include:${APSIS_UI_PLUGIN_ID}`,
          disabled: state.apsisDisabled,
          options: { id: APSIS_UI_PLUGIN_ID, name: APSIS_UI_PLUGIN_NAME, disabled: state.apsisDisabled },
          parent: rootParent,
          fiber: { uid: state.apsisDisabled ? null : 2, state: state.apsisDisabled ? 4 : 2 },
        },
      ]
    },
  }
}

describe('UI Mode YAML Patch Manipulation', () => {
  it('creates both shell entries from empty or flow-empty patch documents in clean block YAML', () => {
    const fromEmpty = patchUiModeYaml('', 'apsis')
    expect(fromEmpty.changed).toBe(true)
    expect(readPersistedUiModeFromYaml(fromEmpty.content)).toBe('apsis')
    expect(fromEmpty.content).toContain(`- id: ${NATIVE_UI_PLUGIN_ID}`)
    expect(fromEmpty.content).toContain(`- id: ${APSIS_UI_PLUGIN_ID}`)

    const fromFlow = patchUiModeYaml('[]\n', 'native')
    expect(fromFlow.changed).toBe(true)
    expect(readPersistedUiModeFromYaml(fromFlow.content)).toBe('native')
    expect(fromFlow.content).not.toContain('[')
  })

  it('preserves comments, unrelated entries, and !!js expressions across bidirectional toggles without duplicates', () => {
    const initial = [
      '# Top profile header comment',
      '- id: system-prompt',
      '  config:',
      '    personaPrefix: Custom persona',
      '    dynamicFlag: !!js process.env.APSIS_DEMO',
      '',
      '# Existing UI layout comment',
      '- id: ui-layout',
      '  disabled: false',
      '',
    ].join('\n')

    const toApsis = patchUiModeYaml(initial, 'apsis')
    expect(toApsis.changed).toBe(true)
    expect(toApsis.content).toContain('# Top profile header comment')
    expect(toApsis.content).toContain('# Existing UI layout comment')
    expect(toApsis.content).toContain('personaPrefix: Custom persona')
    expect(toApsis.content).toContain('!!js process.env.APSIS_DEMO')
    expect(readPersistedUiModeFromYaml(toApsis.content)).toBe('apsis')

    // Re-applying same mode is a strict no-op
    const idempotentApsis = patchUiModeYaml(toApsis.content, 'apsis')
    expect(idempotentApsis.changed).toBe(false)
    expect(idempotentApsis.content).toBe(toApsis.content)

    // Toggle back to native -> updates both entries in place without adding duplicates
    const backToNative = patchUiModeYaml(toApsis.content, 'native')
    expect(backToNative.changed).toBe(true)
    expect(readPersistedUiModeFromYaml(backToNative.content)).toBe('native')
    expect(backToNative.content.match(/id:\s*ui-layout/g)).toHaveLength(1)
    expect(backToNative.content.match(/id:\s*apsis-ui-shell/g)).toHaveLength(1)
    expect(backToNative.content).toContain('# Top profile header comment')
    expect(backToNative.content).toContain('!!js process.env.APSIS_DEMO')
  })

  it('handles comment-only patch files, !!js disabled expressions, and insert rows cleanly', () => {
    const commentOnly = '# Only a comment so far\n'
    const res = patchUiModeYaml(commentOnly, 'apsis')
    expect(res.changed).toBe(true)
    expect(res.content).toContain('# Only a comment so far')
    expect(readPersistedUiModeFromYaml(res.content)).toBe('apsis')

    const jsDisabled = [
      '- id: ui-layout',
      '  disabled: !!js process.env.USE_APSIS === "1"',
      '- id: apsis-ui-shell',
      '  disabled: !!js process.env.USE_APSIS !== "1"',
      '',
    ].join('\n')
    expect(readPersistedUiModeFromYaml(jsDisabled)).toBeNull()
    const replacedJs = patchUiModeYaml(jsDisabled, 'apsis')
    expect(replacedJs.changed).toBe(true)
    expect(replacedJs.content).not.toContain('!!js')
    expect(readPersistedUiModeFromYaml(replacedJs.content)).toBe('apsis')

    const withInsert = [
      '- insert:',
      '    - id: apsis-ui-shell',
      '      name: "@apsis-ai/ui-shell"',
      '      disabled: true',
      '',
    ].join('\n')
    const afterInsert = patchUiModeYaml(withInsert, 'apsis')
    expect(afterInsert.changed).toBe(true)
    expect(readPersistedUiModeFromYaml(afterInsert.content)).toBe('apsis')
  })

  it('rejects malformed YAML and non-sequence roots with structured UiModeError', () => {
    expect(() => patchUiModeYaml('id: not-a-sequence\n', 'apsis')).toThrow(UiModeError)
    expect(() => patchUiModeYaml('- [unterminated', 'apsis')).toThrow(UiModeError)
  })

  it('detects CLI --patch overlay overrides accurately', () => {
    expect(detectCliPatchOverride(undefined)).toBe(false)
    expect(detectCliPatchOverride([])).toBe(false)
    expect(detectCliPatchOverride([{ id: 'system-prompt', config: {} }])).toBe(false)
    expect(detectCliPatchOverride([{ id: NATIVE_UI_PLUGIN_ID, disabled: true }])).toBe(true)
    expect(detectCliPatchOverride([{ id: APSIS_UI_PLUGIN_ID, disabled: false }])).toBe(true)
    expect(
      detectCliPatchOverride([
        { insert: [{ id: APSIS_UI_PLUGIN_ID, name: APSIS_UI_PLUGIN_NAME, disabled: false }] },
      ]),
    ).toBe(true)
  })

  it('detects CLI --patch overlay overrides from DSH 0.3.0 overlayPaths YAML files on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ui-mode-overlay-'))
    try {
      const neutralPath = join(dir, 'neutral.patch.yml')
      const overridePath = join(dir, 'override.patch.yml')
      const nestedInsertPath = join(dir, 'nested.patch.yml')
      writeFileSync(
        neutralPath,
        [
          '- id: system-prompt',
          '  config:',
          '    personaPrefix: !!js "process.env.TEST_PERSONA ?? \'ok\'"',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        overridePath,
        [
          `- id: ${NATIVE_UI_PLUGIN_ID}`,
          '  disabled: false',
          '',
        ].join('\n'),
        'utf8',
      )
      writeFileSync(
        nestedInsertPath,
        [
          '- insert:',
          '    - id: custom-group',
          '      group: true',
          '      config:',
          `        - id: ${APSIS_UI_PLUGIN_ID}`,
          `          name: '${APSIS_UI_PLUGIN_NAME}'`,
          '          disabled: true',
          '',
        ].join('\n'),
        'utf8',
      )

      expect(await detectCliPatchOverrideFromPaths(undefined)).toBe(false)
      expect(await detectCliPatchOverrideFromPaths([])).toBe(false)
      expect(await detectCliPatchOverrideFromPaths([join(dir, 'missing.patch.yml')])).toBe(false)
      expect(await detectCliPatchOverrideFromPaths([neutralPath])).toBe(false)
      expect(await detectCliPatchOverrideFromPaths([neutralPath, overridePath])).toBe(true)
      expect(await detectCliPatchOverrideFromPaths([nestedInsertPath])).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Async Atomic Write & Profile File Lock', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ui-mode-lock-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('serializes writers via <file>.lock, takes over stale dead-PID locks, and times out on active lock', async () => {
    const dir = makeTempDir()
    const target = join(dir, 'package.json')
    const lockPath = `${target}.lock`
    writeFileSync(target, '{}\n', 'utf8')

    // Stale lock with nonexistent PID should be taken over cleanly
    writeFileSync(lockPath, '999999999\n', 'utf8')
    const ranAfterTakeover = await withFileLock(
      target,
      async () => {
        expect(existsSync(lockPath)).toBe(true)
        expect(readFileSync(lockPath, 'utf8')).toBe(`${String(process.pid)}\n`)
        return 'acquired'
      },
      { waitMs: 500 },
    )
    expect(ranAfterTakeover).toBe('acquired')
    expect(existsSync(lockPath)).toBe(false)

    // Active lock held by current process -> second contender times out with ApsisFileLockTimeoutError
    await withFileLock(
      target,
      async () => {
        await expect(
          withFileLock(target, async () => 'never', { waitMs: 80 }),
        ).rejects.toBeInstanceOf(ApsisFileLockTimeoutError)
      },
      { waitMs: 500 },
    )
  })

  it('retries writeUtf8Atomic on transient Windows EBUSY/EPERM rename errors', async () => {
    const dir = makeTempDir()
    const target = join(dir, 'cordis.patch.yml')
    let attempts = 0

    await writeUtf8Atomic(target, '- id: ui-layout\n  disabled: true\n', {
      forceRetryOnLock: true,
      async renameImpl(src, dest) {
        attempts += 1
        if (attempts < 3) {
          throw Object.assign(new Error('transient lock'), { code: attempts === 1 ? 'EBUSY' : 'EPERM' })
        }
        const data = readFileSync(src, 'utf8')
        rmSync(src, { force: true })
        writeFileSync(dest, data, 'utf8')
      },
    })

    expect(attempts).toBe(3)
    expect(readFileSync(target, 'utf8')).toBe('- id: ui-layout\n  disabled: true\n')
  })
})

describe('/api/apsis/ui-mode Atomic Switch, Persistence, Rollback & Auth', () => {
  const tempDirs: string[] = []
  const makeTempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-ui-mode-http-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  async function startRouteServer(opts: {
    profile?: ProfileContextLike
    hmr?: HmrServiceLike
    loader?: LoaderServiceLike
    rejectUnauthorized?: (req: IncomingMessage) => number | undefined
    lockWaitMs?: number
  }) {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    const fakeWebServer = {
      register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }) {
        routes.set(route.path, route.handler)
        return () => {
          routes.delete(route.path)
        }
      },
    } as unknown as WebServer

    const controller = createUiModeController({
      getProfileContext: () => opts.profile,
      getHmr: () => opts.hmr,
      getLoader: () => opts.loader,
      lockWaitMs: opts.lockWaitMs,
    })

    const disposeRoute = mountUiModeWebRoute({
      webServer: fakeWebServer,
      controller,
      rejectUnauthorized:
        opts.rejectUnauthorized ?? (req => (req.headers['x-auth'] === 'ok' ? undefined : 401)),
    })

    const server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handler = routes.get(pathname)
      if (!handler) {
        res.writeHead(404).end()
        return
      }
      void handler(req, res)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port
    const baseUrl = `http://127.0.0.1:${String(port)}`

    return {
      baseUrl,
      controller,
      async close() {
        disposeRoute()
        await new Promise<void>(resolve => server.close(() => resolve()))
      },
    }
  }

  it('enforces fail-closed auth (401/403/503), method checks (405), and schema validation (400/415)', async () => {
    const dir = makeTempDir()
    const profile: ProfileContextLike = { dir, patchPath: join(dir, 'cordis.patch.yml') }
    let authDecision: number | undefined = 401
    const srv = await startRouteServer({
      profile,
      rejectUnauthorized: () => authDecision,
    })

    try {
      // 401 on GET, POST, and unsupported DELETE
      expect((await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`)).status).toBe(401)
      expect(
        (
          await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
          })
        ).status,
      ).toBe(401)
      expect((await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, { method: 'DELETE' })).status).toBe(401)

      // 403 fail-closed
      authDecision = 403
      const forbidden = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`)
      expect(forbidden.status).toBe(403)
      expect(await forbidden.json()).toEqual({ ok: false, error: 'Forbidden' })

      // Authorized: check 405, 415, 400
      authDecision = undefined
      const methodNotAllowed = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, { method: 'DELETE' })
      expect(methodNotAllowed.status).toBe(405)
      expect(methodNotAllowed.headers.get('allow')).toBe('GET, POST')

      const badCt = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      })
      expect(badCt.status).toBe(415)

      const badMode = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'setUiMode', mode: 'invalid-mode' }),
      })
      expect(badMode.status).toBe(400)

      const badAction = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'otherAction', mode: 'apsis' }),
      })
      expect(badAction.status).toBe(400)
    } finally {
      await srv.close()
    }
  })

  it('performs single-pass atomic switch inside file lock + hmr.runExclusive, persists across restart, and is idempotent', async () => {
    const dir = makeTempDir()
    const patchPath = join(dir, 'cordis.patch.yml')
    const lockPath = join(dir, 'package.json.lock')
    writeFileSync(join(dir, 'package.json'), '{}\n', 'utf8')
    writeFileSync(
      patchPath,
      '# User settings\n- id: system-prompt\n  config:\n    personaPrefix: keep\n',
      'utf8',
    )

    const shellState: MockShellState = { nativeDisabled: false, apsisDisabled: true }
    const loader = createMockLoader(shellState)

    let insideExclusive = false
    const reconcileCalls: Array<{ requiredIds: readonly string[]; lockHeld: boolean; exclusive: boolean }> = []
    const hmr: HmrServiceLike = {
      async runExclusive(op) {
        if (insideExclusive) throw new Error('HMR transactions cannot be nested')
        insideExclusive = true
        try {
          return await op()
        } finally {
          insideExclusive = false
        }
      },
      async reconcileProfile(requiredIds = []) {
        if (!insideExclusive) throw new Error('HMR profile reconciliation must run inside runExclusive')
        reconcileCalls.push({
          requiredIds: [...requiredIds],
          lockHeld: existsSync(lockPath),
          exclusive: insideExclusive,
        })
        const diskMode = readPersistedUiModeFromYaml(readFileSync(patchPath, 'utf8'))
        if (diskMode === 'apsis') {
          shellState.nativeDisabled = true
          shellState.apsisDisabled = false
        } else if (diskMode === 'native') {
          shellState.nativeDisabled = false
          shellState.apsisDisabled = true
        }
        return { warnings: [] }
      },
    }

    const profile: ProfileContextLike = { dir, patchPath }
    const srv = await startRouteServer({ profile, hmr, loader })

    try {
      const headers = { 'x-auth': 'ok', 'content-type': 'application/json' }

      // Initial GET -> native + hotSwitchAvailable
      const initial = await (await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, { headers })).json()
      expect(initial).toEqual({
        ok: true,
        mode: 'native',
        hotSwitchAvailable: true,
        overriddenByCliPatch: false,
      })

      // Switch native -> apsis
      const toApsisResp = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
      })
      expect(toApsisResp.status).toBe(200)
      expect(await toApsisResp.json()).toEqual({
        ok: true,
        result: {
          mode: 'apsis',
          requestedMode: 'apsis',
          changed: true,
          hotSwitched: true,
          restartRequired: false,
          overriddenByCliPatch: false,
        },
      })

      // Exactly ONE reconcileProfile call with [apsis-ui-shell], executed under BOTH profile lock AND hmr.runExclusive
      expect(reconcileCalls).toEqual([
        { requiredIds: [APSIS_UI_PLUGIN_ID], lockHeld: true, exclusive: true },
      ])
      expect(existsSync(lockPath)).toBe(false)

      // Disk file preserves comments/unrelated entries and persists apsis mode
      const savedAfterApsis = readFileSync(patchPath, 'utf8')
      expect(savedAfterApsis).toContain('# User settings')
      expect(savedAfterApsis).toContain('personaPrefix: keep')
      expect(readPersistedUiModeFromYaml(savedAfterApsis)).toBe('apsis')

      // GET now reports apsis
      const afterApsis = await (await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, { headers })).json()
      expect(afterApsis).toEqual({
        ok: true,
        mode: 'apsis',
        hotSwitchAvailable: true,
        overriddenByCliPatch: false,
      })

      // Idempotent second call for 'apsis' -> zero reconcileProfile calls!
      const repeatApsisResp = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
      })
      expect(repeatApsisResp.status).toBe(200)
      expect(await repeatApsisResp.json()).toEqual({
        ok: true,
        result: {
          mode: 'apsis',
          requestedMode: 'apsis',
          changed: false,
          hotSwitched: false,
          restartRequired: false,
          overriddenByCliPatch: false,
        },
      })
      expect(reconcileCalls).toHaveLength(1)

      // Switch back apsis -> native
      const toNativeResp = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
      })
      expect(toNativeResp.status).toBe(200)
      expect(await toNativeResp.json()).toEqual({
        ok: true,
        result: {
          mode: 'native',
          requestedMode: 'native',
          changed: true,
          hotSwitched: true,
          restartRequired: false,
          overriddenByCliPatch: false,
        },
      })
      expect(reconcileCalls).toHaveLength(2)
      expect(reconcileCalls[1]).toEqual({
        requiredIds: [NATIVE_UI_PLUGIN_ID],
        lockHeld: true,
        exclusive: true,
      })
      expect(readPersistedUiModeFromYaml(readFileSync(patchPath, 'utf8'))).toBe('native')

      // Simulated restart (fresh controller with no loader yet) reads persisted mode from disk
      const restartedController = createUiModeController({
        getProfileContext: () => profile,
        getHmr: () => undefined,
        getLoader: () => undefined,
      })
      expect(await restartedController.getStatus()).toEqual({
        ok: true,
        mode: 'native',
        hotSwitchAvailable: false,
        overriddenByCliPatch: false,
      })
    } finally {
      await srv.close()
    }
  })

  it('falls back to apsis mode on cold inspection of fresh/unpatched or unreadable profiles (P0-1)', async () => {
    const freshDir = makeTempDir()
    const freshPatchPath = join(freshDir, 'cordis.patch.yml')

    const coldFreshController = createUiModeController({
      getProfileContext: () => ({ dir: freshDir, patchPath: freshPatchPath }),
      getHmr: () => undefined,
      getLoader: () => undefined,
    })
    expect(await coldFreshController.getStatus()).toEqual({
      ok: true,
      mode: 'apsis',
      hotSwitchAvailable: false,
      overriddenByCliPatch: false,
    })

    // Unrelated rows without explicit UI mode pair still default to apsis
    writeFileSync(freshPatchPath, '- id: system-prompt\n  config:\n    foo: bar\n', 'utf8')
    expect(await coldFreshController.getStatus()).toMatchObject({ ok: true, mode: 'apsis' })

    // Corrupt/unparseable patch file safely falls back to apsis
    writeFileSync(freshPatchPath, '- [unterminated', 'utf8')
    expect(await coldFreshController.getStatus()).toMatchObject({ ok: true, mode: 'apsis' })

    // Missing profileContext and loader also defaults to apsis
    const noProfileController = createUiModeController({
      getProfileContext: () => undefined,
      getHmr: () => undefined,
      getLoader: () => undefined,
    })
    expect(await noProfileController.getStatus()).toEqual({
      ok: true,
      mode: 'apsis',
      hotSwitchAvailable: false,
      overriddenByCliPatch: false,
    })
  })

  it('rolls back cordis.patch.yml and re-reconciles previous shell when reconcileProfile throws', async () => {
    const dir = makeTempDir()
    const patchPath = join(dir, 'cordis.patch.yml')
    const originalYaml = '# Precious original patch\n- id: ui-layout\n  disabled: false\n'
    writeFileSync(patchPath, originalYaml, 'utf8')

    const shellState: MockShellState = { nativeDisabled: false, apsisDisabled: true }
    const loader = createMockLoader(shellState)

    const seenRequiredIds: Array<readonly string[]> = []
    let callCount = 0
    const hmr: HmrServiceLike = {
      runExclusive: op => op(),
      async reconcileProfile(requiredIds = []) {
        callCount += 1
        seenRequiredIds.push([...requiredIds])
        if (callCount === 1) {
          // Simulate mid-switch failure after patch was written to disk
          expect(readPersistedUiModeFromYaml(readFileSync(patchPath, 'utf8'))).toBe('apsis')
          shellState.nativeDisabled = true
          shellState.apsisDisabled = true
          throw new Error('Simulated apsis-ui-shell activation failure')
        }
        // Rollback reconcile sees exact original YAML restored and re-enables native shell
        expect(readFileSync(patchPath, 'utf8')).toBe(originalYaml)
        shellState.nativeDisabled = false
        shellState.apsisDisabled = true
        return { warnings: [] }
      },
    }

    const srv = await startRouteServer({ profile: { dir, patchPath }, hmr, loader })
    try {
      const resp = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers: { 'x-auth': 'ok', 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
      })
      expect(resp.status).toBe(500)
      const body = (await resp.json()) as { ok: boolean; code: string; error: string }
      expect(body.ok).toBe(false)
      expect(body.code).toBe('APSIS_UI_MODE_SWITCH_FAILED')
      expect(body.error).toContain('Simulated apsis-ui-shell activation failure')

      // Exact original file restored and previous shell active (never both disabled!)
      expect(readFileSync(patchPath, 'utf8')).toBe(originalYaml)
      expect(seenRequiredIds).toEqual([[APSIS_UI_PLUGIN_ID], [NATIVE_UI_PLUGIN_ID]])
      expect(shellState).toEqual({ nativeDisabled: false, apsisDisabled: true })
    } finally {
      await srv.close()
    }

    // Also verify rollback deletes a newly created cordis.patch.yml if the file did not exist beforehand
    const freshDir = makeTempDir()
    const freshPatchPath = join(freshDir, 'cordis.patch.yml')
    const failOnceHmr: HmrServiceLike = {
      runExclusive: op => op(),
      async reconcileProfile(requiredIds = []) {
        if (requiredIds.includes(APSIS_UI_PLUGIN_ID)) {
          expect(existsSync(freshPatchPath)).toBe(true)
          throw new Error('boom on fresh profile')
        }
        return { warnings: [] }
      },
    }
    const freshController = createUiModeController({
      getProfileContext: () => ({ dir: freshDir, patchPath: freshPatchPath }),
      getHmr: () => failOnceHmr,
      getLoader: () => createMockLoader({ nativeDisabled: false, apsisDisabled: true }),
    })
    await expect(freshController.setUiMode('apsis')).rejects.toMatchObject({
      code: 'APSIS_UI_MODE_SWITCH_FAILED',
    })
    expect(existsSync(freshPatchPath)).toBe(false)

    // Verify double failure (reconcile fails AND rollback reconcile fails) returns structured 500 with rollback note
    const doubleFailDir = makeTempDir()
    const doubleFailPatch = join(doubleFailDir, 'cordis.patch.yml')
    const reportedErrors: unknown[] = []
    const doubleFailCtrl = createUiModeController({
      getProfileContext: () => ({ dir: doubleFailDir, patchPath: doubleFailPatch }),
      getHmr: () => ({
        runExclusive: op => op(),
        async reconcileProfile() {
          throw new Error('always failing reconcile')
        },
      }),
      getLoader: () => createMockLoader({ nativeDisabled: false, apsisDisabled: true }),
      onInternalError: err => reportedErrors.push(err),
    })
    await expect(doubleFailCtrl.setUiMode('apsis')).rejects.toMatchObject({
      code: 'APSIS_UI_MODE_SWITCH_FAILED',
      message: expect.stringContaining('rollback warning: always failing reconcile'),
    })
    expect(reportedErrors).toHaveLength(1)
    expect(existsSync(doubleFailPatch)).toBe(false)
  })

  it('returns 503 for missing profileContext and for profile file lock contention timeout', async () => {
    const noProfileSrv = await startRouteServer({ profile: undefined })
    try {
      const headers = { 'x-auth': 'ok', 'content-type': 'application/json' }
      const resp = await fetch(`${noProfileSrv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
      })
      expect(resp.status).toBe(503)
      expect(await resp.json()).toMatchObject({ ok: false, code: 'APSIS_UI_MODE_NO_PROFILE' })
    } finally {
      await noProfileSrv.close()
    }

    const dir = makeTempDir()
    const lockTarget = join(dir, 'package.json')
    writeFileSync(lockTarget, '{}\n', 'utf8')
    const lockedSrv = await startRouteServer({
      profile: { dir, patchPath: join(dir, 'cordis.patch.yml') },
      lockWaitMs: 60,
    })
    try {
      await withFileLock(
        lockTarget,
        async () => {
          const resp = await fetch(`${lockedSrv.baseUrl}${APSIS_UI_MODE_PATH}`, {
            method: 'POST',
            headers: { 'x-auth': 'ok', 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
          })
          expect(resp.status).toBe(503)
          expect(await resp.json()).toMatchObject({ ok: false, code: 'APSIS_UI_MODE_LOCK_TIMEOUT' })
        },
        { waitMs: 500 },
      )
    } finally {
      await lockedSrv.close()
    }
  })

  it('persists cordis.patch.yml and reports restartRequired: true when hmr service is absent', async () => {
    const dir = makeTempDir()
    const patchPath = join(dir, 'cordis.patch.yml')
    const srv = await startRouteServer({
      profile: { dir, patchPath },
      hmr: undefined,
      loader: createMockLoader({ nativeDisabled: false, apsisDisabled: true }),
    })

    try {
      const headers = { 'x-auth': 'ok', 'content-type': 'application/json' }
      const status = await (await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, { headers })).json()
      expect(status).toEqual({
        ok: true,
        mode: 'native',
        hotSwitchAvailable: false,
        overriddenByCliPatch: false,
      })

      const postResp = await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'setUiMode', mode: 'apsis' }),
      })
      expect(postResp.status).toBe(200)
      expect(await postResp.json()).toEqual({
        ok: true,
        result: {
          mode: 'apsis',
          requestedMode: 'apsis',
          changed: true,
          hotSwitched: false,
          restartRequired: true,
          overriddenByCliPatch: false,
        },
      })
      expect(readPersistedUiModeFromYaml(readFileSync(patchPath, 'utf8'))).toBe('apsis')
    } finally {
      await srv.close()
    }
  })

  it('reports overriddenByCliPatch: true when CLI --patch overlays pin shell disablement', async () => {
    const dir = makeTempDir()
    const patchPath = join(dir, 'cordis.patch.yml')
    const shellState: MockShellState = { nativeDisabled: true, apsisDisabled: false }
    const loader = createMockLoader(shellState)
    const hmr: HmrServiceLike = {
      runExclusive: op => op(),
      // CLI overlay keeps apsis active even after profile patch writes native
      async reconcileProfile() {
        return { warnings: [] }
      },
    }

    const overlayPath = join(dir, 'cli-ui-mode.patch.yml')
    writeFileSync(
      overlayPath,
      [
        `- id: ${NATIVE_UI_PLUGIN_ID}`,
        '  disabled: true',
        `- id: ${APSIS_UI_PLUGIN_ID}`,
        '  disabled: false',
        '',
      ].join('\n'),
      'utf8',
    )
    const srv = await startRouteServer({
      profile: {
        dir,
        patchPath,
        overlayPaths: [overlayPath],
      },
      hmr,
      loader,
    })

    try {
      const headers = { 'x-auth': 'ok', 'content-type': 'application/json' }
      const getBody = await (await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, { headers })).json()
      expect(getBody).toEqual({
        ok: true,
        mode: 'apsis',
        hotSwitchAvailable: true,
        overriddenByCliPatch: true,
      })

      const postBody = await (
        await fetch(`${srv.baseUrl}${APSIS_UI_MODE_PATH}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ action: 'setUiMode', mode: 'native' }),
        })
      ).json()
      expect(postBody).toEqual({
        ok: true,
        result: {
          mode: 'apsis',
          requestedMode: 'native',
          changed: true,
          hotSwitched: false,
          restartRequired: false,
          overriddenByCliPatch: true,
        },
      })
      // Profile patch still persisted the user preference for future non-overlay boots
      expect(readPersistedUiModeFromYaml(readFileSync(patchPath, 'utf8'))).toBe('native')
    } finally {
      await srv.close()
    }
  })

  it('wires /api/apsis/ui-mode and apsisCoreInfra.getUiMode/setUiMode through CoreInfraPlugin Cordis lifecycle', async () => {
    const dir = makeTempDir()
    const patchPath = join(dir, 'cordis.patch.yml')
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    const shellState: MockShellState = { nativeDisabled: false, apsisDisabled: true }

    const ctx = new Context()
    try {
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('profileContext', {
        name: 'apsis',
        dir,
        patchPath,
        overlayPaths: [],
      })
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('loader', createMockLoader(shellState))
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('hmr', {
        runExclusive: <T>(op: () => Promise<T>) => op(),
        async reconcileProfile() {
          const mode = readPersistedUiModeFromYaml(readFileSync(patchPath, 'utf8'))
          shellState.nativeDisabled = mode === 'apsis'
          shellState.apsisDisabled = mode !== 'apsis'
          return { warnings: [] }
        },
      } satisfies HmrServiceLike)
      ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('webServer', {
        register(route: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }) {
          routes.set(route.path, route.handler)
          return () => {
            routes.delete(route.path)
          }
        },
      })
      // Without `connection` service provided yet, auth MUST fail closed with 503
      const fork = ctx.plugin(CoreInfraPlugin, { storageDir: dir })
      await sleep(30)

      expect(routes.has(APSIS_UI_MODE_PATH)).toBe(true)

      const server = createServer((req, res) => {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
        const h = routes.get(pathname)
        if (!h) {
          res.writeHead(404).end()
          return
        }
        void h(req, res)
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
      const port = (server.address() as { port: number }).port

      try {
        // Fail closed 503 when `connection` gate is absent
        const failClosed = await fetch(`http://127.0.0.1:${String(port)}${APSIS_UI_MODE_PATH}`)
        expect(failClosed.status).toBe(503)

        // Provide `connection` gate -> authorized requests succeed
        ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('connection', {
          requestRejection: (req: IncomingMessage) => (req.headers['x-auth'] === 'ok' ? undefined : 401),
        })

        const getRes = await fetch(`http://127.0.0.1:${String(port)}${APSIS_UI_MODE_PATH}`, {
          headers: { 'x-auth': 'ok' },
        })
        expect(getRes.status).toBe(200)
        expect(await getRes.json()).toEqual({
          ok: true,
          mode: 'native',
          hotSwitchAvailable: true,
          overriddenByCliPatch: false,
        })

        // Service-level API also works directly
        const switchRes = await ctx.apsisCoreInfra.setUiMode('apsis')
        expect(switchRes.mode).toBe('apsis')
        expect(switchRes.hotSwitched).toBe(true)
        expect((await ctx.apsisCoreInfra.getUiMode()).mode).toBe('apsis')
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()))
        fork.dispose()
        await sleep(30)
        expect(routes.has(APSIS_UI_MODE_PATH)).toBe(false)
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
