import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import {
  bootApsisHost,
  migrateLegacyLlmPiPatch,
  migrateLegacyLlmPiPatchFile,
  transformLegacyLlmPiPatchYaml,
} from '../src/index.js'

const requireFromHost = createRequire(import.meta.url)

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('@apsis-ai/llm-pi pre-boot migration & live Host boot', () => {
  it('idempotently rewrites legacy llm-pi-ai package name while preserving comments, config, other rows, and !!js tags', () => {
    const profileDir = makeTempDir('apsis-llm-pi-migrate-')

    // Absent file returns false cleanly
    expect(migrateLegacyLlmPiPatch(profileDir)).toBe(false)

    const patchPath = join(profileDir, 'cordis.patch.yml')
    const initialYaml = [
      '# User profile overrides',
      '- id: llm-pi-ai',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '  config:',
      '    providers:',
      '      google:',
      '        apiKeyEnv: GEMINI_API_KEY',
      '- id: custom-plugin',
      "  name: '@apsis-ai/ui-shell'",
      '  disabled: !!js "false"',
      '- insert:',
      '    - id: llm-pi-ai',
      "      name: '@deepseek-ai/dsh-llm-pi-ai'",
      '    - id: untouched-row',
      "      name: '@deepseek-ai/dsh-llm-deepseek-api-key'",
      '',
    ].join('\n')
    writeFileSync(patchPath, initialYaml, 'utf8')

    // First run migrates both top-level and insert rows
    expect(migrateLegacyLlmPiPatch(profileDir)).toBe(true)
    const afterFirst = readFileSync(patchPath, 'utf8')
    expect(afterFirst).not.toContain('@deepseek-ai/dsh-llm-pi-ai')
    expect(afterFirst).toContain('@apsis-ai/llm-pi')
    expect(afterFirst).toContain('# User profile overrides')
    expect(afterFirst).toContain('apiKeyEnv: GEMINI_API_KEY')
    expect(afterFirst).toContain('!!js "false"')
    expect(afterFirst).toContain('@deepseek-ai/dsh-llm-deepseek-api-key')

    // Second run is a pure no-op (byte-for-byte unchanged)
    expect(migrateLegacyLlmPiPatch(profileDir)).toBe(false)
    expect(readFileSync(patchPath, 'utf8')).toBe(afterFirst)
  })

  it('does not touch unrelated rows or already-migrated profiles', () => {
    const profileDir = makeTempDir('apsis-llm-pi-noop-')
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const alreadyMigrated = [
      '- id: llm-pi-ai',
      "  name: '@apsis-ai/llm-pi'",
      '- id: other-row',
      "  name: '@deepseek-ai/dsh-llm-pi-ai'",
      '',
    ].join('\n')
    writeFileSync(patchPath, alreadyMigrated, 'utf8')

    expect(migrateLegacyLlmPiPatch(profileDir)).toBe(false)
    expect(readFileSync(patchPath, 'utf8')).toBe(alreadyMigrated)
  })

  it('migrates nested group: true / sequence config rows, retries transient EBUSY/EPERM renames, and preserves POSIX file mode', () => {
    const nestedYaml = [
      '- insert:',
      '    - id: providers-group',
      '      group: true',
      '      config:',
      '        - id: llm-pi-ai',
      "          name: '@deepseek-ai/dsh-llm-pi-ai'",
      '          config:',
      '            providers:',
      '              openai:',
      '                displayName: Nested Group OpenAI',
      '- id: explicit-group-override',
      '  config:',
      '    - id: llm-pi-ai',
      "      name: '@deepseek-ai/dsh-llm-pi-ai'",
      '',
    ].join('\n')

    const transformed = transformLegacyLlmPiPatchYaml(nestedYaml)
    expect(transformed.changed).toBe(true)
    expect(transformed.content).not.toContain('@deepseek-ai/dsh-llm-pi-ai')
    expect(transformed.content.match(/@apsis-ai\/llm-pi/g)).toHaveLength(2)
    expect(transformed.content).toContain('displayName: Nested Group OpenAI')

    const dir = makeTempDir('apsis-llm-pi-atomic-')
    const patchPath = join(dir, 'cordis.patch.yml')
    writeFileSync(patchPath, nestedYaml, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      chmodSync(patchPath, 0o600)
    }

    let renameAttempts = 0
    const migrated = migrateLegacyLlmPiPatchFile(patchPath, {
      forceRetryOnLock: true,
      backoffScheduleMs: [1, 1, 1],
      renameImpl(src, dest) {
        renameAttempts += 1
        if (renameAttempts < 3) {
          throw Object.assign(new Error('transient lock'), { code: renameAttempts === 1 ? 'EBUSY' : 'EPERM' })
        }
        const content = readFileSync(src, 'utf8')
        rmSync(src, { force: true })
        writeFileSync(dest, content, { encoding: 'utf8', mode: 0o600 })
      },
    })

    expect(migrated).toBe(true)
    expect(renameAttempts).toBe(3)
    expect(readFileSync(patchPath, 'utf8')).not.toContain('@deepseek-ai/dsh-llm-pi-ai')
    if (process.platform !== 'win32') {
      expect(statSync(patchPath).mode & 0o777).toBe(0o600)
    }
  })

  it(
    'migrates $DSH_HOME/cordis.patch.yml on disk and transforms external options.patchFiles overlays without mutating external files',
    async () => {
      const customHome = makeTempDir('apsis-llm-pi-home-overlay-')
      const externalOverlayDir = makeTempDir('apsis-llm-pi-ext-overlay-')

      // 1. Seed legacy `$DSH_HOME/cordis.patch.yml` (home-level patch loaded after profile patch by dsh-app-boot)
      const homePatchPath = join(customHome, 'cordis.patch.yml')
      writeFileSync(
        homePatchPath,
        [
          '- id: llm-pi-ai',
          "  name: '@deepseek-ai/dsh-llm-pi-ai'",
          '  config:',
          '    providers:',
          '      google:',
          '        displayName: Home Layer Google',
          '',
        ].join('\n'),
        'utf8',
      )

      // 2. Seed an external caller-owned `--patch` overlay with legacy package name AND a relative inserted local plugin (R2-#10)
      const localPluginPath = join(externalOverlayDir, 'local-overlay-probe.mjs')
      writeFileSync(
        localPluginPath,
        `export const name = 'r2-relative-overlay-probe'\nexport function apply(ctx) { ctx.provide('r2RelativeOverlayProbe', { loadedFromOriginalDir: true }) }\n`,
        'utf8',
      )

      const externalOverlayPath = join(externalOverlayDir, 'caller-overlay.patch.yml')
      const originalExternalOverlay = [
        '- id: llm-pi-ai',
        "  name: '@deepseek-ai/dsh-llm-pi-ai'",
        '  config:',
        '    providers:',
        '      google:',
        '        displayName: External Overlay Google',
        '- insert:',
        '    - id: r2-relative-overlay-probe',
        "      name: './local-overlay-probe.mjs'",
        '',
      ].join('\n')
      writeFileSync(externalOverlayPath, originalExternalOverlay, 'utf8')

      // Pure transform also anchors relative paths inside nested `group: true` inserts
      const nestedAnchorTest = transformLegacyLlmPiPatchYaml(
        [
          '- id: llm-pi-ai',
          "  name: '@deepseek-ai/dsh-llm-pi-ai'",
          '- insert:',
          '    - id: nested-grp',
          '      group: true',
          '      config:',
          '        - id: nested-local',
          "          name: '../sibling/plugin.mjs'",
          '',
        ].join('\n'),
        { anchorBaseDir: externalOverlayDir },
      )
      expect(nestedAnchorTest.changed).toBe(true)
      expect(nestedAnchorTest.content).toContain(join(externalOverlayDir, '..', 'sibling', 'plugin.mjs'))

      let stagedPathForStopCheck: string | undefined
      const host = await bootApsisHost({
        mode: 'custom',
        customHome,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
        patchFiles: [externalOverlayPath],
      })

      try {
        // `$DSH_HOME/cordis.patch.yml` was migrated atomically on disk
        const migratedHomePatch = readFileSync(homePatchPath, 'utf8')
        expect(migratedHomePatch).toContain('@apsis-ai/llm-pi')
        expect(migratedHomePatch).not.toContain('@deepseek-ai/dsh-llm-pi-ai')

        // Caller's external overlay file was NOT mutated on disk
        expect(readFileSync(externalOverlayPath, 'utf8')).toBe(originalExternalOverlay)

        // Relative inserted plugin in the migrated external overlay resolved against original directory (R2-#10)
        const probeSvc = (host.ctx as unknown as {
          get(name: 'r2RelativeOverlayProbe'): { loadedFromOriginalDir?: boolean } | undefined
        }).get('r2RelativeOverlayProbe')
        expect(probeSvc?.loadedFromOriginalDir).toBe(true)

        // Live Cordis composition received the migrated overlay config (highest precedence)
        const llmSvc = (host.ctx as unknown as {
          get(name: 'llm'): {
            listConfigurableProviders(): readonly { provider: string; settingsNs: string; displayName: string }[]
          } | undefined
        }).get('llm')
        const googleRow = llmSvc?.listConfigurableProviders().find(row => row.provider === 'google')
        expect(googleRow?.settingsNs).toBe('llm-pi-ai')
        expect(googleRow?.displayName).toBe('External Overlay Google')

        // DSH 0.3.0-rc.5 (`overlayPaths`): staged overlay patch file must stay readable on disk
        // throughout Host lifetime so HMR / ui-mode / plugin-manager re-reads never hit ENOENT.
        const profileCtx = (host.ctx as unknown as {
          get(name: 'profileContext'): ProfileContext | undefined
        }).get('profileContext')
        expect(profileCtx?.overlayPaths.length).toBe(1)
        const stagedOverlayPath = profileCtx!.overlayPaths[0]!
        expect(existsSync(stagedOverlayPath)).toBe(true)
        const reloadedPatches = readProfilePatches('apsis', profileCtx!)
        expect(reloadedPatches.length).toBeGreaterThan(0)
        // Track staged overlay path to assert cleanup after host.stop()
        stagedPathForStopCheck = stagedOverlayPath
      } finally {
        await host.stop()
      }
      expect(stagedPathForStopCheck).toBeDefined()
      expect(existsSync(stagedPathForStopCheck!)).toBe(false)
    },
    60_000,
  )

  it(
    'migrates a pre-seeded legacy user profile, boots @apsis-ai/llm-pi under settingsNs llm-pi-ai with pi-ai@1.10+, enforces fail-closed snapshot auth, and preserves single-instance Cordis',
    async () => {
      // Single-instance Cordis check across host -> bundle-app -> @apsis-ai/llm-pi
      const hostCordisPath = requireFromHost.resolve('@deepseek-ai/cordis')
      const bundleAppPkgPath = requireFromHost.resolve('@apsis-ai/bundle-app/package.json')
      const requireFromBundleApp = createRequire(bundleAppPkgPath)
      const llmPiPkgPath = requireFromBundleApp.resolve('@apsis-ai/llm-pi/package.json')
      const requireFromLlmPi = createRequire(llmPiPkgPath)
      const llmPiCordisPath = requireFromLlmPi.resolve('@deepseek-ai/cordis')
      expect(llmPiCordisPath).toBe(hostCordisPath)
      expect(requireFromLlmPi('@deepseek-ai/cordis').Context).toBe(Context)

      const customHome = makeTempDir('apsis-llm-pi-boot-')
      const profileDir = join(customHome, 'profiles', 'apsis')
      mkdirSync(profileDir, { recursive: true })
      const patchPath = join(profileDir, 'cordis.patch.yml')
      writeFileSync(
        patchPath,
        [
          '- id: llm-pi-ai',
          "  name: '@deepseek-ai/dsh-llm-pi-ai'",
          '  config:',
          '    providers:',
          '      google:',
          '        displayName: Google Migrated Test',
          '',
        ].join('\n'),
        'utf8',
      )

      const host = await bootApsisHost({
        mode: 'custom',
        customHome,
        shareExternalAgents: false,
        port: 0,
        openBrowser: false,
      })

      try {
        // Legacy profile patch was migrated on disk before boot
        expect(existsSync(patchPath)).toBe(true)
        const migratedPatch = readFileSync(patchPath, 'utf8')
        expect(migratedPatch).toContain('@apsis-ai/llm-pi')
        expect(migratedPatch).not.toContain('@deepseek-ai/dsh-llm-pi-ai')

        // Loader mounted @apsis-ai/llm-pi under canonical id: llm-pi-ai
        const loader = (host.ctx as unknown as {
          get(name: 'loader'): {
            entries(): Iterable<{ options: { id?: string; name?: string }; fiber?: { state?: number } }>
          } | undefined
        }).get('loader')
        expect(loader).toBeDefined()
        const entries = [...loader!.entries()]
        const llmPiEntry = entries.find(e => e.options.id === 'llm-pi-ai')
        expect(llmPiEntry?.options.name).toBe('@apsis-ai/llm-pi')
        expect(llmPiEntry?.fiber?.state).toBe(2)

        // ctx.apsisLlmPi service is mounted with pi-ai@1.10+ and preserved google profile
        const llmPiSvc = (host.ctx as unknown as {
          get(name: 'apsisLlmPi'): {
            getSnapshot(): {
              settingsNs: string
              piAiVersion: string
              configuredProviders: readonly string[]
              catalogProviderCount: number
              catalog: { refreshEnabled: boolean; refreshUrlConfigured: boolean }
              googleAiUltra: { active: boolean; enabled: boolean }
            }
          } | undefined
        }).get('apsisLlmPi')
        expect(llmPiSvc).toBeDefined()
        const snap = llmPiSvc!.getSnapshot()
        expect(snap.settingsNs).toBe('llm-pi-ai')
        expect(snap.piAiVersion).toMatch(/^1\.(1[0-9]|[2-9]\d)\./)
        expect(snap.configuredProviders).toContain('google')
        expect(snap.catalogProviderCount).toBeGreaterThan(30)
        expect(snap.catalog.refreshEnabled).toBe(false)
        expect(snap.catalog.refreshUrlConfigured).toBe(false)
        expect(snap.googleAiUltra.enabled).toBe(false)
        expect(snap.googleAiUltra.active).toBe(false)

        // ctx.llm reports configurable providers under settingsNs: 'llm-pi-ai'
        const llmSvc = (host.ctx as unknown as {
          get(name: 'llm'): {
            listConfigurableProviders(): readonly { provider: string; settingsNs: string; displayName: string }[]
          } | undefined
        }).get('llm')
        const googleRow = llmSvc?.listConfigurableProviders().find(row => row.provider === 'google')
        expect(googleRow?.settingsNs).toBe('llm-pi-ai')
        expect(googleRow?.displayName).toBe('Google Migrated Test')

        // Fail-closed Host HTTP route check: unauthenticated request gets 401
        const origin = new URL(host.url).origin
        const unauthRes = await fetch(`${origin}/api/apsis/llm-pi/snapshot`)
        expect(unauthRes.status).toBe(401)
      } finally {
        await host.stop()
      }
    },
    60_000,
  )
})
