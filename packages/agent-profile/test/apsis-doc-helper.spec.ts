import { execFileSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertMcpTemplateSyntax,
  assertNotUpstreamDshHome,
  createExclusiveFileWithIdentity,
  isUpstreamDshPathLogical,
  listAcpAgents,
  listMcpServers,
  MAX_TIMER_DELAY_MS,
  mutateLspConfig,
  parsePatchDocument,
  removeAcpAgent,
  removeMcpServer,
  RESERVED_TOOL_NAMES,
  resolveCanonicalPath,
  resolveTargetPaths,
  runCli,
  sanitizeArgsArrayForOutput,
  sanitizeDiagnosticText,
  sanitizeOutputValue,
  sanitizeUrlForOutput,
  showLspConfig,
  upsertAcpAgent,
  upsertMcpOAuthBridge,
  upsertMcpServer,
  validatePatch,
  withProfileWriteLock,
} from '../skills/apsis-doc/scripts/apsis-config-helper.mjs'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, '../../..')
const SKILL_DIR = resolve(THIS_DIR, '../skills/apsis-doc')
const SCRIPT_PATH = join(SKILL_DIR, 'scripts/apsis-config-helper.mjs')

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function collectFilesRecursive(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full))
    } else {
      out.push(full)
    }
  }
  return out
}

function runHelperCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): { exitCode: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.DSH_HOME
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { exitCode: 0, stdout, stderr: '' }
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string }
    return {
      exitCode: err.status ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    }
  }
}

async function loadUpstreamDshModules() {
  const reqBundle = createRequire(join(REPO_ROOT, 'packages/bundle-app/package.json'))
  const webAppDir = dirname(reqBundle.resolve('@deepseek-ai/dsh-web-app/package.json'))
  const reqWeb = createRequire(join(webAppDir, 'package.json'))
  const reqHost = createRequire(join(REPO_ROOT, 'apps/host/package.json'))
  const appBootDir = dirname(reqHost.resolve('@deepseek-ai/dsh-app-boot/package.json'))
  const reqAppBoot = createRequire(join(appBootDir, 'package.json'))

  const [mcpManagerMod, mcpClientMod, subagentAcpMod, appBootMod, loaderMod] = await Promise.all([
    import(pathToFileURL(reqWeb.resolve('@deepseek-ai/dsh-mcp-manager')).href),
    import(pathToFileURL(reqWeb.resolve('@deepseek-ai/dsh-mcp-client')).href),
    import(pathToFileURL(reqBundle.resolve('@deepseek-ai/dsh-subagent-acp')).href),
    import(pathToFileURL(reqHost.resolve('@deepseek-ai/dsh-app-boot')).href),
    import(pathToFileURL(reqAppBoot.resolve('@deepseek-ai/cordis-plugin-loader')).href),
  ])
  return { mcpManagerMod, mcpClientMod, subagentAcpMod, appBootMod, loaderMod }
}

function findGuaranteedDeadPid(): number {
  for (let candidate = 999_999; candidate >= 900_000; candidate -= 7) {
    try {
      process.kill(candidate, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return candidate
      }
    }
  }
  throw new Error('Could not find an unused PID for stale lock takeover test')
}

describe('apsis-doc skill assets, neutrality & R1-#11 / R1-#15 alignment', () => {
  it('validates SKILL.md frontmatter, docs contracts, and all referenced files', () => {
    const skillPath = join(SKILL_DIR, 'SKILL.md')
    expect(existsSync(skillPath)).toBe(true)
    const raw = readFileSync(skillPath, 'utf8')

    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
    expect(fmMatch).not.toBeNull()
    const fm = fmMatch![1]!
    expect(fm).toMatch(/^name:\s*apsis-doc\s*$/m)
    expect(fm).toMatch(/^description:\s*.+$/m)

    for (const keyword of ['MCP', 'mcp-remote', '${credential:REF}', 'Codex', 'Claude Code', 'ACP', 'LSP']) {
      expect(fm).toContain(keyword)
    }

    // R1-#15: subagent-model-selection-settings is configured in UI, NOT managed by apsis-config-helper.mjs.
    expect(raw).not.toMatch(/Managed profile settings.*subagent-model-selection-settings/i)
    expect(raw).toContain('Workshop → Plugins → Subagents')
    expect(raw).toContain('@deepseek-ai/dsh-hmr')
    expect(raw).toContain('~/.dsh')
    expect(raw).toContain('scripts/apsis-config-helper.mjs')

    const referenced = [
      'references/architecture-and-services.md',
      'references/mcp-and-credentials.md',
      'references/subagents-and-lsp.md',
      'references/custom-presets-and-bundles.md',
      'scripts/apsis-config-helper.mjs',
    ]
    for (const rel of referenced) {
      expect(raw).toContain(rel)
      const abs = join(SKILL_DIR, rel)
      expect(existsSync(abs)).toBe(true)
      expect(readFileSync(abs, 'utf8').trim().length).toBeGreaterThan(200)
    }

    // R1-#11: Runnable CLI examples must NOT hardcode `--home ~/.apsis`.
    const mcpRef = readFileSync(join(SKILL_DIR, 'references/mcp-and-credentials.md'), 'utf8')
    const subRef = readFileSync(join(SKILL_DIR, 'references/subagents-and-lsp.md'), 'utf8')
    expect(mcpRef).not.toContain('--home ~/.apsis')
    expect(subRef).not.toContain('--home ~/.apsis')

    // R1-#15 & R2-#13: Live inspection documents `ApsisLspAuto` `snapshot`, deterministic boot-time static reservation, and two-step live HMR override.
    expect(subRef).toContain('"provider": "ApsisLspAuto"')
    expect(subRef).toContain('"method": "snapshot"')
    expect(subRef).toContain('loader.entries()')
    expect(subRef).toContain('deterministically')
    expect(subRef).toContain('two-step procedure')
    expect(subRef).toContain('Live HMR override')
  })

  it('maintains 100% MIT-clean concept neutrality across all apsis-doc files', () => {
    const files = collectFilesRecursive(SKILL_DIR)
    expect(files.length).toBeGreaterThanOrEqual(6)

    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'Windows personal user path', regex: /[A-Za-z]:\\Users\\[^\\\s`"']+/i },
      { label: 'Windows local workspace path', regex: /[A-Za-z]:\\workspace\\/i },
      { label: 'macOS personal user path', regex: /\/Users\/(?!name\b)[A-Za-z0-9._-]+/i },
      { label: 'Linux personal home path', regex: /\/home\/[A-Za-z0-9._-]+/i },
      { label: 'private tunnel URL', regex: /https?:\/\/[^\s]*(?:ngrok|trycloudflare|tailscale|ts\.net)/i },
    ]

    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      for (const { label, regex } of forbiddenPatterns) {
        expect(content, `${file} must not contain ${label}`).not.toMatch(regex)
      }
    }
  })
})

describe('R1-#1 (P0) & R1-#13 (P2): __jsExpr injection & prototype-key rejection', () => {
  it('blocks __jsExpr and __proto__ across CLI inputs, programmatic APIs, and validatePatch, matching cordis-plugin-loader', async () => {
    const { loaderMod } = await loadUpstreamDshModules()
    // Confirm upstream Cordis loader treats any object with own/inherited `__jsExpr` as executable JS!
    expect(loaderMod.isJsExpr({ __jsExpr: 'process.exit(1)' })).toBe(true)

    const homeDir = makeTempDir('apsis-jsexpr-')
    const opts = { homeDir }

    // 1. MCP server name rejection (`__proto__` and `__jsExpr`; R3-#16 aligns `constructor`/`prototype` with Settings)
    for (const bad of ['__jsExpr', '__proto__']) {
      await expect(
        upsertMcpServer({ name: bad, transport: 'stdio', command: 'node' }, opts),
      ).rejects.toThrow()
    }

    // 2. MCP env / headers / reconnect rejection (both plain & null-prototype / Object.defineProperty)
    const protoEnv = Object.create(null) as Record<string, string>
    protoEnv['__proto__'] = 'polluted'
    await expect(
      upsertMcpServer({ name: 'ok1', transport: 'stdio', command: 'node', env: protoEnv }, opts),
    ).rejects.toThrow(/forbidden/i)

    await expect(
      upsertMcpServer({ name: 'ok2', transport: 'stdio', command: 'node', env: { __jsExpr: '1+1' } }, opts),
    ).rejects.toThrow(/forbidden/i)

    await expect(
      upsertMcpServer(
        {
          name: 'ok3',
          transport: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          headers: { __jsExpr: 'process.env' },
        },
        opts,
      ),
    ).rejects.toThrow(/forbidden/i)

    await expect(
      upsertMcpServer(
        {
          name: 'ok4',
          transport: 'stdio',
          command: 'node',
          reconnect: { __jsExpr: '1' } as never,
        },
        opts,
      ),
    ).rejects.toThrow(/forbidden/i)

    // 3. ACP env rejection
    await expect(
      upsertAcpAgent({ name: 'demo-acp', command: 'agy', env: { __jsExpr: '1' } }, opts),
    ).rejects.toThrow(/forbidden/i)

    // 4. CLI inputs reject __jsExpr and __proto__
    const cliJsExpr = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'cli-bad',
      '--transport',
      'stdio',
      '--command',
      'node',
      '--env',
      '__jsExpr=process.exit(1)',
    ])
    expect(cliJsExpr.exitCode).toBe(1)
    expect(JSON.parse(cliJsExpr.stdout).error).toMatch(/forbidden/i)

    const cliProtoHeader = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'cli-bad-hdr',
      '--transport',
      'streamable-http',
      '--url',
      'https://mcp.example.com/mcp',
      '--header',
      '__proto__=bad',
    ])
    expect(cliProtoHeader.exitCode).toBe(1)

    // 5. validatePatch catches __jsExpr & __proto__ keys anywhere in YAML AST while allowing legitimate !!js scalars
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      demo:',
        '        transport: stdio',
        '        command: node',
        '        env:',
        '          __jsExpr: "process.exit(1)"',
        '',
      ].join('\n'),
      'utf8',
    )
    const report1 = validatePatch(opts)
    expect(report1.ok).toBe(false)
    expect(report1.errors.some(e => e.includes('__jsExpr'))).toBe(true)

    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      __proto__:',
        '        transport: stdio',
        '        command: node',
        '',
      ].join('\n'),
      'utf8',
    )
    const report2 = validatePatch(opts)
    expect(report2.ok).toBe(false)
    expect(report2.errors.some(e => e.includes('__proto__'))).toBe(true)
  })
})

describe('R1-#2 (P1) & R1-#16 (P2): ~/.dsh isolation, backup safety & cross-platform portability', () => {
  it('validates pure cross-platform logical path matching across win32, darwin, and linux', () => {
    // Pure Win32 paths (case-insensitive)
    expect(isUpstreamDshPathLogical('C:\\FakeHome\\.dsh', 'C:\\FakeHome', 'win32')).toBe(true)
    expect(isUpstreamDshPathLogical('C:\\FakeHome\\.DSH\\profiles\\apsis', 'C:\\FakeHome', 'win32')).toBe(true)
    expect(isUpstreamDshPathLogical('~/.dsh', 'C:\\FakeHome', 'win32')).toBe(true)
    expect(isUpstreamDshPathLogical('C:\\FakeHome\\.apsis', 'C:\\FakeHome', 'win32')).toBe(false)

    // Pure macOS paths (case-insensitive)
    expect(isUpstreamDshPathLogical('/tmp/fakehome/.DSH/profiles', '/tmp/fakehome', 'darwin')).toBe(true)
    expect(isUpstreamDshPathLogical('~/.dsh/profiles/apsis', '/tmp/fakehome', 'darwin')).toBe(true)
    expect(isUpstreamDshPathLogical('/tmp/fakehome/.apsis', '/tmp/fakehome', 'darwin')).toBe(false)

    // Pure Linux paths (case-sensitive)
    expect(isUpstreamDshPathLogical('/tmp/fakehome/.dsh', '/tmp/fakehome', 'linux')).toBe(true)
    expect(isUpstreamDshPathLogical('/tmp/fakehome/.dsh/profiles/apsis', '/tmp/fakehome', 'linux')).toBe(true)
    expect(isUpstreamDshPathLogical('/tmp/fakehome/.DSH', '/tmp/fakehome', 'linux')).toBe(false)

    // assertNotUpstreamDshHome enforces simulated platforms portably
    expect(() => assertNotUpstreamDshHome('C:\\FakeHome\\.DSH', 'C:\\FakeHome', 'win32')).toThrow(/off-limits/i)
    expect(() => assertNotUpstreamDshHome('/tmp/fakehome/.dsh', '/tmp/fakehome', 'linux')).toThrow(/off-limits/i)
  })

  it('refuses OS-native symlink/junction aliases into ~/.dsh, symlinked .bak targets, and hardlink mutation', async () => {
    const fakeUserHome = makeTempDir('apsis-fake-home-')
    const fakeUpstreamDsh = join(fakeUserHome, '.dsh')
    mkdirSync(fakeUpstreamDsh, { recursive: true })

    // Native symlink (POSIX) or directory junction (Windows) targeting ~/.dsh
    const aliasBase = makeTempDir('apsis-alias-')
    const aliasPath = join(aliasBase, 'sneaky-link')
    if (process.platform === 'win32') {
      symlinkSync(fakeUpstreamDsh, aliasPath, 'junction')
    } else {
      symlinkSync(fakeUpstreamDsh, aliasPath, 'dir')
    }

    expect(() => assertNotUpstreamDshHome(aliasPath, fakeUserHome)).toThrow(/off-limits/i)
    expect(() =>
      assertNotUpstreamDshHome(join(aliasPath, 'profiles', 'apsis'), fakeUserHome),
    ).toThrow(/off-limits/i)

    // Planted hardlink at cordis.patch.yml.bak must NOT overwrite external linked file
    const homeDir = makeTempDir('apsis-hardlink-home-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const backupPath = join(profileDir, 'cordis.patch.yml.bak')
    writeFileSync(patchPath, '[]\n', 'utf8')

    const externalFile = join(homeDir, 'external-sentinel.txt')
    writeFileSync(externalFile, 'EXTERNAL_MUST_STAY_INTACT', 'utf8')
    linkSync(externalFile, backupPath)

    await upsertMcpServer(
      { name: 'safe-srv', transport: 'stdio', command: 'node' },
      { homeDir, userHomeDir: fakeUserHome },
    )
    // Atomic exclusive temp-file + rename replaced `.bak` with a fresh inode!
    expect(readFileSync(externalFile, 'utf8')).toBe('EXTERNAL_MUST_STAY_INTACT')
    expect(readFileSync(backupPath, 'utf8')).toBe('[]\n')

    // Missing both --home and DSH_HOME fails closed
    const prev = process.env.DSH_HOME
    delete process.env.DSH_HOME
    try {
      expect(() => resolveTargetPaths({})).toThrow(/No target DSH_HOME specified/i)
    } finally {
      if (prev !== undefined) process.env.DSH_HOME = prev
    }

    // Fail-closed on invalid path with NUL byte (non-ENOENT/ENOTDIR error)
    expect(() => resolveCanonicalPath('bad\0path')).toThrow()
  })
})

describe('R1-#3 (P1): strict secret redaction across dry-run, list, validate, and errors', () => {
  it('redacts URL userinfo, sensitive query params, raw args, headers, and env while keeping ${credential:REF} visible', async () => {
    // Direct unit checks on shared sanitizers
    expect(
      sanitizeUrlForOutput('https://alice:topsecret@mcp.example.com/mcp?access_token=raw123&mode=fast'),
    ).toBe('https://mcp.example.com/mcp?access_token=[redacted]&mode=fast')

    expect(
      sanitizeUrlForOutput('https://mcp.example.com/mcp?api_key=${credential:MY_KEY}&token=raw456'),
    ).toBe('https://mcp.example.com/mcp?api_key=${credential:MY_KEY}&token=[redacted]')

    expect(
      sanitizeArgsArrayForOutput([
        '-y',
        'mcp-remote',
        'https://user:pass@mcp.example.com/sse?sig=rawsig',
        '--token=rawtoken123',
        '--api-key',
        'rawkey456',
        '--token=${credential:SAFE_TOK}',
        'Bearer sk-secret1234567890',
      ]),
    ).toEqual([
      '-y',
      'mcp-remote',
      'https://mcp.example.com/sse?sig=[redacted]',
      '--token=[redacted]',
      '--api-key',
      '[redacted]',
      '--token=${credential:SAFE_TOK}',
      '[redacted]',
    ])

    expect(sanitizeDiagnosticText('failed connecting to https://u:p@api.example.com/v1?key=SECRET1 with Bearer tok999')).toBe(
      'failed connecting to https://api.example.com/v1?key=[redacted] with Bearer [redacted]',
    )

    // Dry-run MUST NOT print unrelated servers or raw secrets from cordis.patch.yml!
    const homeDir = makeTempDir('apsis-redact-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      unrelated-secret:',
        '        transport: streamable-http',
        '        url: https://bob:UNRELATED_PASS@secret.example.com/mcp?token=UNRELATED_QTOK',
        '        headers:',
        '          Authorization: "Bearer UNRELATED_BEARER_TOKEN"',
        '',
      ].join('\n'),
      'utf8',
    )

    const dry = await upsertMcpServer(
      {
        name: 'new-srv',
        transport: 'streamable-http',
        url: 'https://carol:NEW_PASS@mcp.example.com/mcp?api_key=NEW_QKEY',
        headers: { Authorization: 'Bearer NEW_RAW_BEARER' },
      },
      { homeDir, dryRun: true },
    )
    const dryJson = JSON.stringify(dry)
    expect(dryJson).not.toContain('UNRELATED_PASS')
    expect(dryJson).not.toContain('UNRELATED_QTOK')
    expect(dryJson).not.toContain('UNRELATED_BEARER_TOKEN')
    expect(dryJson).not.toContain('unrelated-secret')
    expect(dryJson).not.toContain('NEW_PASS')
    expect(dryJson).not.toContain('NEW_QKEY')
    expect(dryJson).not.toContain('NEW_RAW_BEARER')
    expect(dry.preview?.server?.headers?.Authorization).toBe('[redacted]')

    // mcp list redacts all raw secrets in both JSON and default CLI mode
    const listedCli = runHelperCli(['--home', homeDir, 'mcp', 'list'])
    expect(listedCli.exitCode).toBe(0)
    expect(listedCli.stdout).not.toContain('UNRELATED_PASS')
    expect(listedCli.stdout).not.toContain('UNRELATED_QTOK')
    expect(listedCli.stdout).not.toContain('UNRELATED_BEARER_TOKEN')
  })
})

describe('R1-#4 (P1): CLI missing option value must not swallow --dry-run or other helper flags', () => {
  it('rejects `--arg --dry-run` with zero disk writes, while accepting inline `--arg=--dry-run`', () => {
    const homeDir = makeTempDir('apsis-cli-flags-')

    // Missing value followed by `--dry-run` must FAIL and write nothing!
    const bad = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'flag-test',
      '--transport',
      'stdio',
      '--command',
      'node',
      '--arg',
      '--dry-run',
    ])
    expect(bad.exitCode).toBe(1)
    expect(JSON.parse(bad.stdout).error).toMatch(/Option "--arg" is missing a value/i)
    expect(existsSync(join(homeDir, 'profiles', 'apsis', 'cordis.patch.yml'))).toBe(false)

    // Inline `--arg=--dry-run` cleanly passes literal `'--dry-run'` to the child args
    const good = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'flag-test',
      '--transport',
      'stdio',
      '--command',
      'node',
      '--arg=--dry-run',
      '--arg',
      '-y',
      '--arg',
      '--stdio',
    ])
    expect(good.exitCode).toBe(0)
    const listed = listMcpServers({ homeDir })
    expect(listed.servers[0]?.args).toEqual(['--dry-run', '-y', '--stdio'])
  })
})

describe('R1-#5 (P1): shared profile writer lock (package.json.lock) coordination & stale takeover', () => {
  it('serializes concurrent mutations with zero lost writes, respects live locks, and takes over dead-PID locks', async () => {
    const homeDir = makeTempDir('apsis-lock-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    const lockPath = join(profileDir, 'package.json.lock')

    // 1. Concurrent mutations all succeed without losing sibling servers
    await Promise.all([
      upsertMcpServer({ name: 'srv-1', transport: 'stdio', command: 'node' }, { homeDir }),
      upsertMcpServer({ name: 'srv-2', transport: 'stdio', command: 'node' }, { homeDir }),
      upsertMcpServer({ name: 'srv-3', transport: 'stdio', command: 'node' }, { homeDir }),
    ])
    expect(listMcpServers({ homeDir }).servers.map(s => s.name).sort()).toEqual(['srv-1', 'srv-2', 'srv-3'])
    expect(existsSync(lockPath)).toBe(false)

    // 2. Active lock held by live PID blocks writer until released (or times out cleanly)
    let releaseOuter!: () => void
    const outerReady = new Promise<void>(r => {
      const done = r
      void withProfileWriteLock(profileDir, async () => {
        done()
        await new Promise<void>(res => {
          releaseOuter = res
        })
      })
    })
    await outerReady
    expect(existsSync(lockPath)).toBe(true)

    // Short timeout fails loudly while active lock is held
    await expect(
      upsertMcpServer(
        { name: 'blocked-srv', transport: 'stdio', command: 'node' },
        { homeDir, lockWaitMs: 60 },
      ),
    ).rejects.toThrow(/Timed out waiting for profile writer lock/i)

    // Contender waiting longer succeeds immediately once outer lock releases
    const pendingWrite = upsertMcpServer(
      { name: 'waited-srv', transport: 'stdio', command: 'node' },
      { homeDir, lockWaitMs: 3_000 },
    )
    setTimeout(() => releaseOuter(), 40)
    const waitedResult = await pendingWrite
    expect(waitedResult.ok).toBe(true)
    expect(listMcpServers({ homeDir }).servers.map(s => s.name)).toContain('waited-srv')
    expect(existsSync(lockPath)).toBe(false)

    // 3. Stale lock with exited PID is taken over automatically via `.takeover-<hash>`
    const deadPid = findGuaranteedDeadPid()
    writeFileSync(lockPath, `${deadPid}\n`, { encoding: 'utf8', mode: 0o600 })
    const afterTakeover = await upsertMcpServer(
      { name: 'after-stale', transport: 'stdio', command: 'node' },
      { homeDir, lockWaitMs: 2_000 },
    )
    expect(afterTakeover.ok).toBe(true)
    expect(listMcpServers({ homeDir }).servers.map(s => s.name)).toContain('after-stale')
    expect(existsSync(lockPath)).toBe(false)
    expect(readdirSync(profileDir).filter(f => f.includes('.takeover-'))).toEqual([])
  })
})

describe('R1-#6 (P1) & R1-#7 (P1): dsh-app-boot row semantics & lossless AST merge preservation', () => {
  it('handles later disabled-only rows, skips mismatched package names, and rejects ambiguous duplicate config rows', async () => {
    const { appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-rows-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    // Row 0 has mismatched name (skipped by dsh-app-boot), Row 1 has config.servers.A, Row 2 has disabled: false only!
    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        "  name: '@other/unrelated-package'",
        '  config:',
        '    servers:',
        '      ignored:',
        '        transport: stdio',
        '        command: ignored-cmd',
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      serverA:',
        '        transport: stdio',
        '        command: node',
        '- id: mcp-manager',
        '  disabled: false',
        '',
      ].join('\n'),
      'utf8',
    )

    // Upserting serverB MUST edit Row 1 in place and preserve BOTH serverA and Row 2 (`disabled: false`)!
    const res = await upsertMcpServer(
      { name: 'serverB', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' },
      { homeDir },
    )
    expect(res.ok).toBe(true)

    // Compose with real installed `dsh-app-boot` over a synthetic base row to prove runtime result = [serverA, serverB] + disabled: false!
    const baseLayer = [
      { insert: [{ id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: {} } }] },
    ]
    const userPatches = appBootMod.loadOverlayPatches('test', patchPath)
    const composed = appBootMod.composeEntries([baseLayer, userPatches])
    const mcpRow = composed.find((r: { id?: string }) => r.id === 'mcp-manager')
    expect(mcpRow.disabled).toBe(false)
    expect(Object.keys(mcpRow.config.servers)).toEqual(['serverA', 'serverB'])

    // validatePatch flags the mismatched-name row with a warning
    const v = validatePatch({ homeDir })
    expect(v.ok).toBe(true)
    expect(v.warnings.some(w => w.includes('mismatched name'))).toBe(true)

    // Ambiguous duplicate applicable config rows MUST fail loudly on mutation!
    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      first:',
        '        transport: stdio',
        '        command: node',
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      second:',
        '        transport: stdio',
        '        command: node',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(
      upsertMcpServer({ name: 'third', transport: 'stdio', command: 'node' }, { homeDir }),
    ).rejects.toThrow(/Multiple applicable "config" rows/i)
  })

  it('preserves comments, !!js tags, disabled state, reconnect, timeouts, untouched env/headers, and refuses overwriting dynamic AST nodes', async () => {
    const homeDir = makeTempDir('apsis-ast-merge-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    writeFileSync(
      patchPath,
      [
        '# Top-level user patch comment',
        '- id: session-query-sqlite',
        '  config:',
        "    path: !!js dshHomePath('storages', 'session-query.sqlite')",
        '    openAt: first-search # inline comment',
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      # Keep my server comment',
        '      my-stdio:',
        '        transport: stdio',
        '        command: node',
        '        args:',
        '          - server.js',
        '        env:',
        '          KEEP_ME: "${credential:EXISTING_KEY}"',
        '          DYNAMIC_VAL: !!js process.env.CUSTOM_FLAG',
        '        enabled: false',
        '        startupTimeoutMs: 45000',
        '        reconnect:',
        '          enabled: true',
        '          initialDelayMs: 1000',
        '          maxDelayMs: 15000',
        '          maxAttempts: 5',
        '',
      ].join('\n'),
      'utf8',
    )

    // Partial update without `--enabled`: MUST keep enabled=false, reconnect, startupTimeoutMs, KEEP_ME, DYNAMIC_VAL (!!js), and comments!
    const upd = await upsertMcpServer(
      { name: 'my-stdio', env: { ADDED_VAR: 'hello' } },
      { homeDir },
    )
    expect(upd.action).toBe('updated')
    expect(upd.enabled).toBe(false)

    const yamlText = readFileSync(patchPath, 'utf8')
    expect(yamlText).toContain('# Top-level user patch comment')
    expect(yamlText).toContain("path: !!js dshHomePath('storages', 'session-query.sqlite')")
    expect(yamlText).toContain('# Keep my server comment')
    expect(yamlText).toContain('DYNAMIC_VAL: !!js process.env.CUSTOM_FLAG')
    expect(yamlText).toContain('KEEP_ME: "${credential:EXISTING_KEY}"')
    expect(yamlText).toContain('ADDED_VAR: hello')
    expect(yamlText).toContain('enabled: false')
    expect(yamlText).toContain('startupTimeoutMs: 45000')
    expect(yamlText).toContain('maxAttempts: 5')
    expect(parsePatchDocument(yamlText).errors).toEqual([])

    // Switching transport without `--replace` MUST fail; with `--replace` succeeds cleanly
    await expect(
      upsertMcpServer(
        { name: 'my-stdio', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        { homeDir },
      ),
    ).rejects.toThrow(/--replace/i)

    const replaced = await upsertMcpServer(
      {
        name: 'my-stdio',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer ${credential:HTTP_TOK}' },
        replace: true,
      },
      { homeDir },
    )
    expect(replaced.action).toBe('replaced')
    expect(replaced.transport).toBe('streamable-http')

    // `--clear-header` clears existing headers before merging new ones
    await upsertMcpServer(
      { name: 'my-stdio', headers: { 'X-Next': '1' }, clearHeader: true },
      { homeDir },
    )
    expect(listMcpServers({ homeDir }).servers[0]?.headers).toEqual({ 'X-Next': '1' })

    // Dynamic `!!js` node or YAML alias at `apsis-lsp-auto.config.disabledServers` or `mcp-manager.config` MUST NOT be overwritten!
    writeFileSync(
      patchPath,
      [
        '- id: apsis-lsp-auto',
        '  config:',
        `    disabledServers: !!js "process.env.DISABLE_LSP ? ['typescript'] : []"`,
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(
      mutateLspConfig({ kind: 'disable', server: 'rust' }, { homeDir }),
    ).rejects.toThrow(/YAML alias nodes are not permitted|Refusing to (?:overwrite|mutate)/i)

    writeFileSync(
      patchPath,
      [
        '- id: anchor-holder',
        '  config:',
        '    shared: &sharedDisabled',
        '      - go',
        '- id: apsis-lsp-auto',
        '  config:',
        '    disabledServers: *sharedDisabled',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(
      mutateLspConfig({ kind: 'disable', server: 'rust' }, { homeDir }),
    ).rejects.toThrow(/YAML alias nodes are not permitted|Refusing to (?:overwrite|mutate)/i)

    writeFileSync(
      patchPath,
      ['- id: mcp-manager', '  config: !!js buildDynamicMcpConfig()', ''].join('\n'),
      'utf8',
    )
    await expect(
      upsertMcpServer({ name: 'x', transport: 'stdio', command: 'node' }, { homeDir }),
    ).rejects.toThrow(/Refusing to (?:overwrite|mutate)/i)
  })
})

describe('R1-#10 (P1) & R1-#12 (P2): ACP root-insert scoping, identity checks, reserved names & omitted providerName', () => {
  it('targets only untargeted root insert blocks, verifies plugin identity, preserves disposeGraceMs, and rejects reserved names', async () => {
    const homeDir = makeTempDir('apsis-acp-rules-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    // Seed a group-targeted `{ id: 'delegation', insert: [...] }` block (NOT a root insert block!)
    writeFileSync(
      patchPath,
      [
        '- id: delegation',
        '  insert:',
        '    - id: custom-group-child',
        "      name: '@example/group-child'",
        '',
      ].join('\n'),
      'utf8',
    )

    // acp upsert MUST NOT append into `{ id: 'delegation', insert: [...] }`; must append a new untargeted `- insert:` block!
    const created = await upsertAcpAgent(
      {
        name: 'my-acp-agent',
        command: 'agy',
        args: ['acp'],
        permission: 'reject',
        disposeGraceMs: 4500,
        disposeEofGraceMs: 8000,
      },
      { homeDir },
    )
    expect(created.action).toBe('created')
    const parsedDoc = parsePatchDocument(readFileSync(patchPath, 'utf8'))
    expect((parsedDoc.contents as { items: unknown[] }).items).toHaveLength(2)

    // Update in place preserves disposeGraceMs, disposeEofGraceMs, permission, toolName!
    const updated = await upsertAcpAgent(
      { name: 'my-acp-agent', args: ['acp', '--quiet'] },
      { homeDir },
    )
    expect(updated.action).toBe('updated')
    expect(updated.permission).toBe('reject')
    expect(updated.toolName).toBe('subagent_my_acp_agent')
    const listed = listAcpAgents({ homeDir })
    expect(listed.agents[0]).toMatchObject({
      name: 'my-acp-agent',
      args: ['acp', '--quiet'],
      disposeGraceMs: 4500,
      disposeEofGraceMs: 8000,
      paired: true,
    })

    // Built-in provider names & built-in tool names are rejected
    for (const reservedProvider of ['spawn', 'fork', 'codex', 'claude-code']) {
      await expect(
        upsertAcpAgent({ name: reservedProvider, command: 'my-cli' }, { homeDir }),
      ).rejects.toThrow(/conflicts with built-in/i)
    }
    for (const reservedTool of ['subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'lsp', 'read', 'team_task_create']) {
      await expect(
        upsertAcpAgent({ name: 'valid-slug', command: 'my-cli', toolName: reservedTool }, { homeDir }),
      ).rejects.toThrow(/conflicts with built-in/i)
    }

    // Refuse to mutate/remove an unrelated row sharing the id `subagent-acp-hijack` with a different `name`
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-hijack',
        "      name: '@example/totally-different-plugin'",
        '      config:',
        '        foo: bar',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(
      upsertAcpAgent({ name: 'hijack', command: 'my-cli' }, { homeDir }),
    ).rejects.toThrow(/expected name "@deepseek-ai\/dsh-subagent-acp"/i)
    await expect(removeAcpAgent('hijack', { homeDir })).rejects.toThrow(
      /expected name "@deepseek-ai\/dsh-subagent-acp"/i,
    )

    // Omitted `providerName` defaults to `'acp'` (matching dsh-subagent-acp) and detects duplicates / pairs by effective identity!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-first',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        command: first-cli',
        '    - id: tool-subagent-acp-first',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: acp',
        '        toolName: subagent_first_default',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    const defaultReport = validatePatch({ homeDir })
    expect(defaultReport.ok).toBe(true)
    expect(defaultReport.warnings).toEqual([])
    expect(listAcpAgents({ homeDir }).agents[0]).toMatchObject({
      providerName: 'acp',
      toolName: 'subagent_first_default',
      paired: true,
    })

    // Duplicate omitted providerName both resolve to 'acp' -> rejected by validatePatch!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-one',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        command: cli-one',
        '    - id: subagent-acp-two',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        command: cli-two',
        '',
      ].join('\n'),
      'utf8',
    )
    const dupReport = validatePatch({ homeDir })
    expect(dupReport.ok).toBe(false)
    expect(dupReport.errors.some(e => e.includes('Duplicate effective ACP providerName "acp"'))).toBe(true)
  })
})

describe('R1-#14 (P2): differential verification against installed DSH 0.2.2-rc.3 schemas & patch loader', () => {
  it('matches installed dsh-app-boot, dsh-mcp-manager, dsh-mcp-client, and dsh-subagent-acp schemas', async () => {
    const { mcpManagerMod, mcpClientMod, subagentAcpMod, appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-diff-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    // 1. Existing empty / comment-only / null cordis.patch.yml is rejected by BOTH validatePatch and dsh-app-boot loadOverlayPatches
    for (const badDoc of ['', '# comment only\n', 'null\n', 'not_a_seq: 1\n']) {
      writeFileSync(patchPath, badDoc, 'utf8')
      expect(validatePatch({ homeDir }).ok).toBe(false)
      expect(() => appBootMod.loadOverlayPatches('test', patchPath)).toThrow()
    }
    // `[]\n` is accepted by BOTH
    writeFileSync(patchPath, '[]\n', 'utf8')
    expect(validatePatch({ homeDir }).ok).toBe(true)
    expect(appBootMod.loadOverlayPatches('test', patchPath)).toEqual([])

    // 2. Reconnect bounds (< 1 initialDelayMs) rejected by BOTH helper and installed dsh-mcp-client ReconnectSchema
    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      bad-reconnect:',
        '        transport: stdio',
        '        command: node',
        '        reconnect:',
        '          initialDelayMs: 0.5',
        '',
      ].join('\n'),
      'utf8',
    )
    expect(validatePatch({ homeDir }).ok).toBe(false)
    expect(() => mcpClientMod.ReconnectSchema({ initialDelayMs: 0.5 })).toThrow()

    // 3. ACP disposeGraceMs / disposeEofGraceMs bounds rejected by helper matching dsh-subagent-acp
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-bad-grace',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: bad-grace',
        '        command: my-cli',
        '        disposeGraceMs: 0',
        '        disposeEofGraceMs: 9999999999',
        '',
      ].join('\n'),
      'utf8',
    )
    const graceReport = validatePatch({ homeDir })
    expect(graceReport.ok).toBe(false)
    expect(graceReport.errors.some(e => e.includes('disposeGraceMs'))).toBe(true)
    expect(graceReport.errors.some(e => e.includes('disposeEofGraceMs'))).toBe(true)

    // 4. End-to-end differential pass: generate MCP + ACP + LSP via helper, then validate with real installed DSH schemas!
    rmSync(patchPath)
    await upsertMcpServer(
      {
        name: 'diff-stdio',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@example/mcp-server'],
        env: { TOKEN: '${credential:DIFF_TOKEN}' },
        startupTimeoutMs: 30_000,
      },
      { homeDir },
    )
    await upsertMcpServer(
      {
        name: 'diff-http',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer ${credential:DIFF_HTTP_TOKEN}' },
      },
      { homeDir },
    )
    await upsertAcpAgent(
      {
        name: 'diff-acp',
        command: 'my-acp-cli',
        args: ['acp'],
        permission: 'reject',
      },
      { homeDir },
    )
    await mutateLspConfig({ kind: 'disable', server: 'rust' }, { homeDir })

    expect(validatePatch({ homeDir }).ok).toBe(true)

    const overlayPatches = appBootMod.loadOverlayPatches('test', patchPath)
    const baseLayer = [
      {
        insert: [
          { id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: {} } },
          { id: 'apsis-lsp-auto', name: '@apsis-ai/core-infra/lsp-auto', config: {} },
        ],
      },
    ]
    const composed = appBootMod.composeEntries([baseLayer, overlayPatches])

    // Validate composed mcp-manager config with actual installed McpServerManager.Config schema
    const composedMcp = composed.find((r: { id?: string }) => r.id === 'mcp-manager')
    expect(() => mcpManagerMod.default.Config(composedMcp.config)).not.toThrow()

    // Validate composed ACP provider config with actual installed dsh-subagent-acp Config schema
    const composedAcp = composed.find((r: { id?: string }) => r.id === 'subagent-acp-diff-acp')
    expect(() => subagentAcpMod.Config(composedAcp.config)).not.toThrow()
    expect(composedAcp.config).toMatchObject({ providerName: 'diff-acp', command: 'my-acp-cli', permission: 'reject' })
  })
})

describe('apsis-config-helper: LSP toggle matrix & end-to-end CLI execution', () => {
  it('supports LSP show, disable, enable, set-enabled, and idempotency without spurious writes', async () => {
    const homeDir = makeTempDir('apsis-lsp-matrix-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    const opts = { homeDir }

    expect(showLspConfig(opts)).toMatchObject({
      ok: true,
      configured: false,
      enabled: true,
      disabledServers: [],
    })
    const noopEnable = await mutateLspConfig({ kind: 'enable', server: 'typescript' }, opts)
    expect(noopEnable.changed).toBe(false)
    expect(existsSync(join(profileDir, 'cordis.patch.yml'))).toBe(false)

    mkdirSync(profileDir, { recursive: true })
    writeFileSync(
      join(profileDir, 'cordis.patch.yml'),
      ['- id: apsis-lsp-auto', '  config:', '    probeTimeoutMs: 8000', ''].join('\n'),
      'utf8',
    )

    const d1 = await mutateLspConfig({ kind: 'disable', server: 'typescript' }, opts)
    expect(d1.disabledServers).toEqual(['typescript'])
    expect(d1.probeTimeoutMs).toBe(8000)

    expect((await mutateLspConfig({ kind: 'disable', server: 'TypeScript' }, opts)).changed).toBe(false)
    expect((await mutateLspConfig({ kind: 'disable', server: 'apsis-auto-typescript' }, opts)).changed).toBe(false)

    const off = await mutateLspConfig({ kind: 'set-enabled', enabled: false }, opts)
    expect(off.enabled).toBe(false)
    expect(off.disabledServers).toEqual(['typescript'])
    expect(off.probeTimeoutMs).toBe(8000)

    const e1 = await mutateLspConfig({ kind: 'enable', server: 'apsis-auto-typescript' }, opts)
    expect(e1.disabledServers).toEqual([])
    expect((await mutateLspConfig({ kind: 'enable', server: 'typescript' }, opts)).changed).toBe(false)
  })

  it('executes full CLI lifecycle via child process with exact exit codes, JSON, and bounds checks', () => {
    const homeDir = makeTempDir('apsis-cli-e2e-')

    expect(runHelperCli(['--home', homeDir, '--json', 'validate']).exitCode).toBe(0)

    const m1 = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'cli-stdio',
      '--transport',
      'stdio',
      '--command',
      'npx',
      '--arg',
      '-y',
      '--arg',
      '@example/mcp-cli',
      '--env',
      'API_KEY=${credential:CLI_KEY}',
    ])
    expect(m1.exitCode).toBe(0)
    expect(JSON.parse(m1.stdout)).toMatchObject({ ok: true, action: 'created', credentialRefs: ['CLI_KEY'] })

    const m2 = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert-oauth-bridge',
      '--name',
      'cli-oauth',
      '--url',
      'https://mcp.example.com/mcp',
    ])
    expect(m2.exitCode).toBe(0)

    const a1 = runHelperCli(
      ['--json', 'acp', 'upsert', '--name', 'cli-acp', '--command', 'agy', '--arg', 'acp', '--permission', 'reject'],
      { DSH_HOME: homeDir },
    )
    expect(a1.exitCode).toBe(0)
    expect(JSON.parse(a1.stdout)).toMatchObject({ ok: true, toolName: 'subagent_cli_acp' })

    expect(runHelperCli(['--home', homeDir, '--json', 'lsp', 'disable', '--server', 'rust']).exitCode).toBe(0)
    expect(runHelperCli(['--home', homeDir, '--json', 'lsp', 'set-enabled', 'false']).exitCode).toBe(0)

    const v1 = runHelperCli(['--home', homeDir, '--json', 'validate'])
    expect(v1.exitCode).toBe(0)
    expect(JSON.parse(v1.stdout)).toMatchObject({
      ok: true,
      valid: true,
      summary: { mcpServers: 2, acpAgents: 1, lspAutoConfigured: true },
    })

    // Dry-run remove performs 0 disk writes
    const dryRm = runHelperCli(['--home', homeDir, '--dry-run', '--json', 'mcp', 'remove', '--name', 'cli-stdio'])
    expect(dryRm.exitCode).toBe(0)
    expect(JSON.parse(dryRm.stdout)).toMatchObject({ ok: true, removed: true, dryRun: true })
    expect(JSON.parse(runHelperCli(['--home', homeDir, '--json', 'mcp', 'list']).stdout).servers).toHaveLength(2)

    // Invalid timeout > MAX_TIMER_DELAY_MS rejected
    const badTimeout = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'bad-t',
      '--transport',
      'stdio',
      '--command',
      'node',
      '--startup-timeout-ms',
      String(MAX_TIMER_DELAY_MS + 1),
    ])
    expect(badTimeout.exitCode).toBe(1)

    // ~/.dsh refusal exits 1
    const blocked = runHelperCli(['--home', '~/.dsh', '--json', 'validate'])
    expect(blocked.exitCode).toBe(1)
    expect(JSON.parse(blocked.stdout).error).toMatch(/off-limits/i)
  })
})

describe('Codex R2 regressions (#1-#11, #14, #15)', () => {
  it('R2-#1 (P0): never inherits !!js tags on scalar overwrite and preserves YAML 1.1 / js-yaml coercible strings losslessly', async () => {
    const { appBootMod, loaderMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-r2-1-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      tagged-srv:',
        '        transport: stdio',
        '        command: !!js process.env.DYN_CMD',
        '        args: !!js "[\'-y\']"',
        '        env:',
        '          DYN_ENV: !!js process.env.SECRET_ENV',
        '        enabled: !!js process.env.ENABLED_FLAG',
        '',
      ].join('\n'),
      'utf8',
    )

    // Partial updates targeting any `!!js`-tagged field MUST be refused (never silently inherit `!!js` tag!)
    await expect(upsertMcpServer({ name: 'tagged-srv', command: 'node' }, { homeDir })).rejects.toThrow(
      /Refusing to mutate tagged YAML node/i,
    )
    await expect(upsertMcpServer({ name: 'tagged-srv', args: ['server.js'] }, { homeDir })).rejects.toThrow(
      /Refusing to mutate tagged YAML node/i,
    )
    await expect(
      upsertMcpServer({ name: 'tagged-srv', env: { DYN_ENV: 'plain-value' } }, { homeDir }),
    ).rejects.toThrow(/Refusing to mutate tagged YAML node/i)
    await expect(upsertMcpServer({ name: 'tagged-srv', enabled: true }, { homeDir })).rejects.toThrow(
      /Refusing to mutate tagged YAML node/i,
    )

    // Explicit `--replace` replaces with clean untagged plain scalars — verified via real dsh-app-boot!
    const rep = await upsertMcpServer(
      {
        name: 'tagged-srv',
        transport: 'stdio',
        command: '0b101',
        args: ['0b101', '-0b101', '0o77', '-0o77', '0x10', '-0x10', '010', 'true', 'false', 'null', '~', 'yes', '123', ' padded '],
        env: {
          BIN: '0b101',
          OCT: '-0o77',
          HEX: '-0x10',
          BOOL: 'true',
          NIL: 'null',
          PAD: ' padded ',
        },
        enabled: true,
        replace: true,
      },
      { homeDir },
    )
    expect(rep.action).toBe('replaced')

    const overlayPatches = appBootMod.loadOverlayPatches('test', patchPath)
    const composed = appBootMod.composeEntries([
      [{ insert: [{ id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: {} } }] }],
      overlayPatches,
    ])
    const srv = composed.find((r: { id?: string }) => r.id === 'mcp-manager').config.servers['tagged-srv']
    expect(loaderMod.isJsExpr(srv.command)).toBe(false)
    expect(srv.command).toBe('0b101')
    expect(srv.enabled).toBe(true)
    expect(srv.args).toEqual([
      '0b101',
      '-0b101',
      '0o77',
      '-0o77',
      '0x10',
      '-0x10',
      '010',
      'true',
      'false',
      'null',
      '~',
      'yes',
      '123',
      ' padded ',
    ])
    expect(srv.env).toEqual({
      BIN: '0b101',
      OCT: '-0o77',
      HEX: '-0x10',
      BOOL: 'true',
      NIL: 'null',
      PAD: ' padded ',
    })
  })

  it('R2-#2, #8, #9 (P1): enforces YAML AST hygiene (unknown tags, non-scalar/merge keys, trimmed forbidden keys, duplicate normalized keys) and in-place numeric-key updates', async () => {
    const { appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-r2-hygiene-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    const rejectedDocs: Array<{ label: string; yaml: string; pattern: RegExp }> = [
      {
        label: 'unknown YAML tag',
        yaml: '- id: custom\n  config:\n    bad: !!unknown 123\n',
        pattern: /YAML warning|unsupported YAML tag/i,
      },
      {
        label: '!!js on non-scalar sequence',
        yaml: '- id: custom\n  config:\n    bad: !!js [1, 2]\n',
        pattern: /unsupported YAML tag|only allowed on YAML scalars/i,
      },
      {
        label: 'YAML merge key <<',
        yaml: '- id: base\n  config: &b\n    x: 1\n- id: child\n  config:\n    <<: *b\n',
        pattern: /merge key/i,
      },
      {
        label: 'aliased mapping key',
        yaml: '- id: a\n  config:\n    k: &k foo\n    ? *k\n    : bar\n',
        pattern: /non-scalar, aliased, or tagged mapping keys/i,
      },
      {
        label: 'non-scalar sequence mapping key',
        yaml: '- id: a\n  config:\n    ? [x, y]\n    : bar\n',
        pattern: /non-scalar, aliased, or tagged mapping keys/i,
      },
      {
        label: 'whitespace-padded forbidden key __jsExpr',
        yaml: '- id: a\n  config:\n    " __jsExpr ": "1+1"\n',
        pattern: /forbidden YAML mapping key/i,
      },
      {
        label: 'whitespace-padded forbidden key __proto__',
        yaml: '- id: a\n  config:\n    " __proto__ ": {}\n',
        pattern: /forbidden YAML mapping key/i,
      },
      {
        label: 'duplicate normalized mapping key 123 vs "123"',
        yaml: '- id: mcp-manager\n  config:\n    servers:\n      123:\n        transport: stdio\n        command: node\n      "123":\n        transport: stdio\n        command: npx\n',
        pattern: /duplicate mapping key/i,
      },
      {
        label: 'unresolved YAML alias',
        yaml: '- id: a\n  config:\n    ref: *DOES_NOT_EXIST\n',
        pattern: /unresolved YAML alias/i,
      },
    ]

    for (const { label, yaml, pattern } of rejectedDocs) {
      writeFileSync(patchPath, yaml, 'utf8')
      const report = validatePatch({ homeDir })
      expect(report.ok, `${label} must fail validatePatch`).toBe(false)
      expect(report.errors.join('\n'), `${label} error message`).toMatch(pattern)
      await expect(
        upsertMcpServer({ name: 'safe', transport: 'stdio', command: 'node' }, { homeDir }),
        `${label} must block mutation`,
      ).rejects.toThrow(pattern)
    }

    // Numeric server key `123:` updated in place must NOT create a duplicate `"123":` key under js-yaml!
    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      123:',
        '        transport: stdio',
        '        command: node',
        '',
      ].join('\n'),
      'utf8',
    )
    const updNum = await upsertMcpServer({ name: '123', args: ['index.js'] }, { homeDir })
    expect(updNum.action).toBe('updated')
    expect(validatePatch({ homeDir }).ok).toBe(true)
    const loaded = appBootMod.loadOverlayPatches('test', patchPath)
    expect(Object.keys(loaded[0].config.servers)).toEqual(['123'])
    expect(loaded[0].config.servers['123'].args).toEqual(['index.js'])
  })

  it('R2-#3 (P1): refuses multiply hard-linked cordis.patch.yml on read and mutation without leaking into .bak', async () => {
    const homeDir = makeTempDir('apsis-r2-hardlink-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const backupPath = join(profileDir, 'cordis.patch.yml.bak')

    const sensitiveExternal = join(homeDir, 'external-secret-file.yml')
    writeFileSync(sensitiveExternal, '- id: external\n  config:\n    secret: DO_NOT_COPY_TO_BAK\n', 'utf8')
    linkSync(sensitiveExternal, patchPath)

    expect(() => validatePatch({ homeDir })).toThrow(/hard-linked/i)
    expect(() => listMcpServers({ homeDir })).toThrow(/hard-linked/i)
    await expect(
      upsertMcpServer({ name: 'srv', transport: 'stdio', command: 'node' }, { homeDir }),
    ).rejects.toThrow(/hard-linked/i)
    expect(existsSync(backupPath)).toBe(false)
  })

  it('R2-#4 (P1): redacts !!js bodies, hyphenated URL tokens, uppercase host/port templates, CLI secret args, YAML parse errors, and CLI error flags', async () => {
    // 1. URL template host/port restoration + hyphenated query params
    expect(
      sanitizeUrlForOutput('https://${credential:HOST}:${credential:PORT}/mcp?api-key=RAW1&access-token=RAW2&refresh-token=RAW3&auth-token=RAW4&ok=1'),
    ).toBe(
      'https://${credential:HOST}:${credential:PORT}/mcp?api-key=[redacted]&access-token=[redacted]&refresh-token=[redacted]&auth-token=[redacted]&ok=1',
    )

    // 2. Expanded CLI args redaction
    expect(
      sanitizeArgsArrayForOutput([
        '--key',
        'RAW_KEY_VAL',
        '--auth-token',
        'RAW_AUTH_VAL',
        '--refresh-token=RAW_REFRESH_VAL',
        'Authorization: Bearer RAW_HEADER_TOK',
        'X-Api-Key: RAW_XAPI_VAL',
        '!!js process.env.LITERAL_JS_SECRET',
      ]),
    ).toEqual([
      '--key',
      '[redacted]',
      '--auth-token',
      '[redacted]',
      '--refresh-token=[redacted]',
      'Authorization: [redacted]',
      'X-Api-Key: [redacted]',
      '[redacted]',
    ])

    // 3. Non-HTTP scheme userinfo redaction
    expect(sanitizeDiagnosticText('failed ftp://alice:FTP_RAW_PASS@files.example.com/a')).toBe(
      'failed ftp://[redacted]@files.example.com/a',
    )

    // 4. `!!js` expression bodies redacted across mcp list, acp list, lsp show, and --dry-run
    const homeDir = makeTempDir('apsis-r2-redact-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      js-srv:',
        '        transport: stdio',
        '        command: !!js "getSecretCmd(\'SUPER_SECRET_CMD\')"',
        '        env:',
        '          TOK: !!js "SUPER_SECRET_ENV_EXPR"',
        '- id: apsis-lsp-auto',
        '  config:',
        '    enabled: !!js "SUPER_SECRET_LSP_BOOL"',
        '    disabledServers: !!js "SUPER_SECRET_LSP_LIST"',
        '- insert:',
        '    - id: subagent-acp-js-agent',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: js-agent',
        '        command: !!js "SUPER_SECRET_ACP_CMD"',
        '',
      ].join('\n'),
      'utf8',
    )

    const mcpOut = JSON.stringify(listMcpServers({ homeDir }))
    const lspOut = JSON.stringify(showLspConfig({ homeDir }))
    const acpOut = JSON.stringify(listAcpAgents({ homeDir }))
    for (const [label, out] of [['mcp', mcpOut], ['lsp', lspOut], ['acp', acpOut]]) {
      expect(out, `${label} must not leak !!js body`).not.toContain('SUPER_SECRET_')
      expect(out, `${label} must redact !!js expression`).toContain('[js-expression:redacted]')
    }

    // 5. YAML parse errors containing secrets must NOT echo raw secrets
    writeFileSync(
      patchPath,
      '- id: mcp-manager\n  config:\n    Authorization: "Bearer YAML_SYNTAX_RAW_SECRET_999\n',
      'utf8',
    )
    const badYamlRes = validatePatch({ homeDir })
    expect(badYamlRes.ok).toBe(false)
    expect(JSON.stringify(badYamlRes)).not.toContain('YAML_SYNTAX_RAW_SECRET_999')

    // 6. Missing-value CLI errors must NOT echo adjacent option values containing secrets
    const cliLeakCheck = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'x',
      '--transport',
      'stdio',
      '--command',
      'node',
      '--env',
      '--header=Authorization:Bearer CLI_SECRET_VALUE_999',
    ])
    expect(cliLeakCheck.exitCode).toBe(1)
    expect(cliLeakCheck.stdout).not.toContain('CLI_SECRET_VALUE_999')
    expect(cliLeakCheck.stderr).not.toContain('CLI_SECRET_VALUE_999')

    // 7. Invalid OAuth bridge URL must not echo userinfo password
    await expect(
      upsertMcpOAuthBridge({ name: 'oauth-bad', url: 'ftp://bob:OAUTH_RAW_SECRET@example.com/mcp' }, { homeDir }),
    ).rejects.toSatisfy((err: Error) => !err.message.includes('OAUTH_RAW_SECRET'))
  })

  it('R2-#5 (P1): rejects `--` separator, trailing positionals, boolean inline values, and `--arg --dry-run=true` with zero disk writes', () => {
    const homeDir = makeTempDir('apsis-r2-cli-')
    const patchPath = join(homeDir, 'profiles', 'apsis', 'cordis.patch.yml')

    const badInvocations: Array<{ label: string; args: string[]; pattern: RegExp }> = [
      {
        label: '`--` separator before --dry-run',
        args: ['--home', homeDir, '--json', 'mcp', 'upsert', '--name', 'x', '--transport', 'stdio', '--command', 'node', '--', '--dry-run'],
        pattern: /Unexpected "--"/i,
      },
      {
        label: 'boolean flag with inline value `--dry-run=true`',
        args: ['--home', homeDir, '--json', '--dry-run=true', 'mcp', 'upsert', '--name', 'x', '--transport', 'stdio', '--command', 'node'],
        pattern: /Boolean option "--dry-run" does not accept an inline value/i,
      },
      {
        label: 'boolean flag with inline value `--json=false`',
        args: ['--home', homeDir, '--json=false', 'validate'],
        pattern: /Boolean option "--json" does not accept an inline value/i,
      },
      {
        label: 'missing value followed by `--dry-run=true`',
        args: ['--home', homeDir, '--json', 'mcp', 'upsert', '--name', 'x', '--transport', 'stdio', '--command', 'node', '--arg', '--dry-run=true'],
        pattern: /Option "--arg" is missing a value/i,
      },
      {
        label: 'missing value followed by `--`',
        args: ['--home', homeDir, '--json', 'mcp', 'upsert', '--name', 'x', '--transport', 'stdio', '--command', 'node', '--arg', '--'],
        pattern: /Option "--arg" is missing a value/i,
      },
      {
        label: 'unexpected trailing positional on validate',
        args: ['--home', homeDir, '--json', 'validate', 'extra-token'],
        pattern: /Unexpected trailing argument/i,
      },
      {
        label: 'unexpected trailing positional on mcp list',
        args: ['--home', homeDir, '--json', 'mcp', 'list', 'extra-token'],
        pattern: /Unexpected trailing argument/i,
      },
    ]

    for (const { label, args, pattern } of badInvocations) {
      const res = runHelperCli(args)
      expect(res.exitCode, `${label} must exit 1`).toBe(1)
      let errText = `${res.stdout}\n${res.stderr}`
      try {
        errText = String((JSON.parse(res.stdout) as { error?: string }).error ?? errText)
      } catch {
        // non-JSON fallback (e.g. `--json=false`)
      }
      expect(errText, `${label} error message`).toMatch(pattern)
      expect(existsSync(patchPath), `${label} must perform 0 disk writes`).toBe(false)
    }

    // Inline `--arg=--dry-run=true` and `--arg=--` pass literally
    const okInline = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert',
      '--name',
      'inline-ok',
      '--transport',
      'stdio',
      '--command',
      'node',
      '--arg=--dry-run=true',
      '--arg=--',
    ])
    expect(okInline.exitCode).toBe(0)
    expect(listMcpServers({ homeDir }).servers[0]?.args).toEqual(['--dry-run=true', '--'])
  })

  it('R2-#6 (P1) & R2-#7 (P1): matches dsh-app-boot falsy-name rows, rejects dynamic id/name & shared-anchor mutations, and preserves scalar comments', async () => {
    const { appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-r2-rows-anchors-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    // 1. Row with `name: null` or `name: ''` IS applied by dsh-app-boot (`if (name && name !== target.name) continue`)!
    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  name: null',
        '  config:',
        '    servers:',
        '      from-null-name:',
        '        transport: stdio',
        '        command: node',
        '- id: apsis-lsp-auto',
        '  name: ""',
        '  config:',
        '    enabled: true # preserve this inline comment',
        '',
      ].join('\n'),
      'utf8',
    )

    expect(listMcpServers({ homeDir }).servers.map(s => s.name)).toEqual(['from-null-name'])
    await upsertMcpServer({ name: 'added-sibling', transport: 'stdio', command: 'npx' }, { homeDir })
    const composed = appBootMod.composeEntries([
      [{ insert: [{ id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: {} } }] }],
      appBootMod.loadOverlayPatches('test', patchPath),
    ])
    expect(Object.keys(composed.find((r: { id?: string }) => r.id === 'mcp-manager').config.servers)).toEqual([
      'from-null-name',
      'added-sibling',
    ])

    // R2-#7: Updating scalar preserves inline comment on `apsis-lsp-auto.config.enabled`
    await mutateLspConfig({ kind: 'set-enabled', enabled: false }, { homeDir })
    expect(readFileSync(patchPath, 'utf8')).toContain('enabled: false # preserve this inline comment')

    // 2. Dynamic `!!js` `id` or `name` fails loud in validatePatch & mutation
    writeFileSync(patchPath, '- id: !!js "\'mcp-manager\'"\n  config:\n    servers: {}\n', 'utf8')
    expect(validatePatch({ homeDir }).ok).toBe(false)
    await expect(
      upsertMcpServer({ name: 'a', transport: 'stdio', command: 'node' }, { homeDir }),
    ).rejects.toThrow(/Ambiguous patch row/i)

    // 3. Shared YAML anchor referenced by alias MUST block mutating either anchor owner or descendant-anchor subtree!
    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      owner:',
        '        transport: stdio',
        '        command: node',
        '        env: &shared_env',
        '          FOO: bar',
        '      borrower:',
        '        transport: stdio',
        '        command: node',
        '        env: *shared_env',
        '',
      ].join('\n'),
      'utf8',
    )
    const beforeAnchorYaml = readFileSync(patchPath, 'utf8')
    await expect(
      upsertMcpServer({ name: 'owner', env: { FOO: 'changed' } }, { homeDir }),
    ).rejects.toThrow(/YAML alias nodes are not permitted|shared YAML anchor/i)
    await expect(
      upsertMcpServer({ name: 'borrower', env: { FOO: 'changed' } }, { homeDir }),
    ).rejects.toThrow(/YAML alias/i)
    await expect(removeMcpServer('owner', { homeDir })).rejects.toThrow(/YAML alias nodes are not permitted|shared YAML anchor/i)
    expect(readFileSync(patchPath, 'utf8')).toBe(beforeAnchorYaml)
  })

  it('R2-#10, #11, #14, #15 (P1/P2): enforces ACP post-insert override detection, provider-ref pairing, reserved tools, and tool capability constraints', async () => {
    const { appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-r2-acp-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    // 1. R2-#10: Subsequent top-level `- id: subagent-acp-<slug>` override blocks upsert/remove while list/validate reflect effective config
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-demo',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: demo',
        '        command: my-acp',
        '        permission: reject',
        '    - id: tool-subagent-acp-demo',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: demo',
        '        toolName: subagent_demo',
        '        maxDepth: provider-managed',
        '- id: subagent-acp-demo',
        '  config:',
        '    providerName: demo',
        '    command: my-acp',
        '    permission: allow',
        '',
      ].join('\n'),
      'utf8',
    )
    expect(listAcpAgents({ homeDir }).agents[0]?.permission).toBe('allow')
    expect(validatePatch({ homeDir }).warnings.some(w => w.includes('subsequent top-level override'))).toBe(true)
    await expect(upsertAcpAgent({ name: 'demo', permission: 'reject' }, { homeDir })).rejects.toThrow(
      /top-level override/i,
    )
    await expect(removeAcpAgent('demo', { homeDir })).rejects.toThrow(/top-level override/i)

    // 2. R2-#11: Partial update preserves omitted `providerName` (`'acp'`) and pairs tool strictly by `tool.config.provider`
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-defaulted',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        command: acp-cli',
        '        permission: reject',
        '    - id: custom-tool-for-defaulted',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: acp',
        '        toolName: subagent_defaulted_tool',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    const updDefaulted = await upsertAcpAgent({ name: 'defaulted', permission: 'allow' }, { homeDir })
    expect(updDefaulted).toMatchObject({
      action: 'updated',
      providerName: 'acp',
      toolId: 'custom-tool-for-defaulted',
      toolName: 'subagent_defaulted_tool',
      permission: 'allow',
    })
    const composedDefaulted = appBootMod.composeEntries([[], appBootMod.loadOverlayPatches('test', patchPath)])
    const provRow = composedDefaulted.find((r: { id?: string }) => r.id === 'subagent-acp-defaulted')
    const toolRow = composedDefaulted.find((r: { id?: string }) => r.id === 'custom-tool-for-defaulted')
    expect(provRow.config.providerName).toBeUndefined()
    expect(provRow.config.permission).toBe('allow')
    expect(toolRow.config.provider).toBe('acp')

    // 3. R2-#11: Cross-paired tool row (`tool-subagent-acp-alpha` pointing at `provider: beta`) MUST be refused!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-alpha',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: alpha',
        '        command: alpha-cli',
        '    - id: tool-subagent-acp-alpha',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: beta',
        '        toolName: subagent_beta',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(upsertAcpAgent({ name: 'alpha', permission: 'allow' }, { homeDir })).rejects.toThrow(
      /Cross-paired ACP tool row/i,
    )
    await expect(removeAcpAgent('alpha', { homeDir })).rejects.toThrow(/cross-paired tool row/i)

    // 4. R2-#14: Expanded built-in reserved tool inventory rejected
    rmSync(patchPath)
    for (const reserved of [
      'working_directory',
      'trigger_list',
      'list_mcp_resources',
      'list_subagent_models',
      'glob',
      'grep',
      'read_file',
      'write_file',
      'edit_file',
      'document_convert',
      'session_history_lookup',
      'draft_feedback',
      'memory_search',
      'cordis_inspect_query',
    ]) {
      await expect(
        upsertAcpAgent({ name: 'custom-slug', command: 'my-cli', toolName: reserved }, { homeDir }),
      ).rejects.toThrow(/conflicts with built-in/i)
    }

    // 5. R2-#15: ACP tool capability constraints rejected by validatePatch (matching dsh-tool-subagent)
    const badToolConfigs: Array<{ label: string; extraYaml: string; pattern: RegExp }> = [
      { label: 'modelSelection: true', extraYaml: '        modelSelection: true', pattern: /modelSelection/i },
      { label: 'modelDiscovery: true', extraYaml: '        modelDiscovery: true', pattern: /modelDiscovery/i },
      { label: 'agentOptions', extraYaml: '        agentOptions:\n          temperature: 0.2', pattern: /agentOptions/i },
      { label: 'agentPreset', extraYaml: '        agentPreset: apsis-task', pattern: /agentPreset/i },
      { label: 'allowedAgentPresets', extraYaml: '        allowedAgentPresets: [apsis-task]', pattern: /allowedAgentPresets/i },
      { label: 'presetSelection: true', extraYaml: '        presetSelection: true', pattern: /presetSelection/i },
      { label: 'legacy persona', extraYaml: '        persona: legacy', pattern: /persona/i },
    ]
    for (const { label, extraYaml, pattern } of badToolConfigs) {
      writeFileSync(
        patchPath,
        [
          '- insert:',
          '    - id: subagent-acp-cap',
          "      name: '@deepseek-ai/dsh-subagent-acp'",
          '      config:',
          '        providerName: cap',
          '        command: cap-cli',
          '    - id: tool-subagent-acp-cap',
          "      name: '@deepseek-ai/dsh-tool-subagent'",
          '      config:',
          '        provider: cap',
          '        toolName: subagent_cap',
          '        maxDepth: provider-managed',
          extraYaml,
          '',
        ].join('\n'),
        'utf8',
      )
      const capReport = validatePatch({ homeDir })
      expect(capReport.ok, `${label} must fail validatePatch`).toBe(false)
      expect(capReport.errors.join('\n'), `${label} error`).toMatch(pattern)
    }
  })
})

describe('Codex R3 regressions (#1-#12, #14-#16)', () => {
  it('R3-#1 & #2 (P1): ownership-verified lock cleanup leaves externally replaced lock inode untouched', async () => {
    const homeDir = makeTempDir('apsis-r3-lock-own-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    const lockPath = join(profileDir, 'package.json.lock')

    await withProfileWriteLock(profileDir, async () => {
      // Simulate external lock swap: remove original lock inode and create a brand-new inode at the same path
      rmSync(lockPath, { force: true })
      writeFileSync(lockPath, 'EXTERNAL_LOCK_OWNER\n', 'utf8')
    })

    // Ownership-verified cleanup MUST NOT delete the newly created external inode!
    expect(existsSync(lockPath)).toBe(true)
    expect(readFileSync(lockPath, 'utf8')).toBe('EXTERNAL_LOCK_OWNER\n')
  })

  it('R3-#3 (P1): recursively redacts nested !!js, multiline strings, header/DB-URI CLI args, and never echoes raw YAML tags', async () => {
    // 1. Recursive output sanitizer on nested objects
    const homeDir = makeTempDir('apsis-r3-redact-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    writeFileSync(
      patchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      nested-js:',
        '        transport: stdio',
        '        command: node',
        '        reconnect:',
        '          enabled: !!js "CANARY_RECONNECT_SECRET"',
        '          initialDelayMs: 500',
        '- insert:',
        '    - id: subagent-acp-nested',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: nested',
        '        command: my-acp',
        '    - id: tool-subagent-acp-nested',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: nested',
        '        toolName: subagent_nested',
        '        maxDepth: !!js "CANARY_MAXDEPTH_SECRET"',
        '',
      ].join('\n'),
      'utf8',
    )

    const mcpListed = JSON.stringify(listMcpServers({ homeDir }))
    const acpListed = JSON.stringify(listAcpAgents({ homeDir }))
    expect(mcpListed).not.toContain('CANARY_RECONNECT_SECRET')
    expect(mcpListed).toContain('[js-expression:redacted]')
    expect(acpListed).not.toContain('CANARY_MAXDEPTH_SECRET')
    expect(acpListed).toContain('[js-expression:redacted]')

    // 2. Multiline !!js string, multiline --refresh-token=, --header=..., and generic DB URI credentials in args
    const sanitizedArgs = sanitizeArgsArrayForOutput([
      '!!js process.env.LINE1\nCANARY_MULTILINE_JS_LINE2',
      '--refresh-token=CANARY_TOK_L1\nCANARY_TOK_L2',
      '--header=X-Api-Key: CANARY_XAPI_HDR',
      '--header=Authorization: Bearer CANARY_BEARER_HDR',
      '-H=Authorization: Bearer CANARY_SHORT_HDR',
      'postgres://dbuser:CANARY_DB_PASS@db.example.com:5432/prod?token=CANARY_DB_QTOK',
    ])
    const serializedArgs = JSON.stringify(sanitizedArgs)
    expect(serializedArgs).not.toContain('CANARY_')
    expect(sanitizedArgs[0]).toBe('[redacted]')
    expect(sanitizedArgs[1]).toBe('--refresh-token=[redacted]')
    expect(sanitizedArgs[2]).toBe('--header=X-Api-Key: [redacted]')
    expect(sanitizedArgs[3]).toBe('--header=Authorization: [redacted]')
    expect(sanitizedArgs[4]).toBe('-H=Authorization: [redacted]')
    expect(sanitizedArgs[5]).toBe('postgres://[redacted]@db.example.com:5432/prod?token=[redacted]')

    // 3. Direct recursive sanitizeOutputValue check
    const nested = sanitizeOutputValue({ a: { b: '!!js x\nCANARY_DEEP_LINE2' } }) as { a: { b: string } }
    expect(nested.a.b).toBe('[redacted]')

    // 4. Unknown custom YAML tag `!CANARY_CUSTOM_TAG` MUST NOT echo `CANARY_CUSTOM_TAG` in validate or CLI errors!
    writeFileSync(patchPath, '- id: custom\n  config:\n    val: !CANARY_CUSTOM_TAG CANARY_VAL\n', 'utf8')
    const tagReport = validatePatch({ homeDir })
    expect(tagReport.ok).toBe(false)
    expect(JSON.stringify(tagReport)).not.toContain('CANARY_CUSTOM_TAG')
    expect(JSON.stringify(tagReport)).not.toContain('CANARY_VAL')
    const cliTag = runHelperCli(['--home', homeDir, '--json', 'validate'])
    expect(cliTag.exitCode).toBe(1)
    expect(cliTag.stdout).not.toContain('CANARY_CUSTOM_TAG')
    expect(cliTag.stdout).not.toContain('CANARY_VAL')
  })

  it('R3-#4 (P1): enforces strict per-subcommand CLI flag whitelists and supports --clear-env on upsert-oauth-bridge', () => {
    const homeDir = makeTempDir('apsis-r3-flags-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    const lockPath = join(profileDir, 'package.json.lock')

    const disallowedCases: Array<{ label: string; args: string[]; flag: string }> = [
      {
        label: 'acp upsert rejects --enabled',
        args: ['--home', homeDir, '--json', 'acp', 'upsert', '--name', 'demo', '--command', 'agy', '--enabled', 'true'],
        flag: '--enabled',
      },
      {
        label: 'validate rejects --replace',
        args: ['--home', homeDir, '--json', 'validate', '--replace'],
        flag: '--replace',
      },
      {
        label: 'mcp list rejects --dry-run',
        args: ['--home', homeDir, '--json', 'mcp', 'list', '--dry-run'],
        flag: '--dry-run',
      },
      {
        label: 'mcp remove rejects --command',
        args: ['--home', homeDir, '--json', 'mcp', 'remove', '--name', 'x', '--command', 'node'],
        flag: '--command',
      },
      {
        label: 'lsp disable rejects --enabled',
        args: ['--home', homeDir, '--json', 'lsp', 'disable', '--server', 'rust', '--enabled', 'false'],
        flag: '--enabled',
      },
    ]

    for (const { label, args, flag } of disallowedCases) {
      const res = runHelperCli(args)
      expect(res.exitCode, `${label} must exit 1`).toBe(1)
      expect(JSON.parse(res.stdout).error, `${label} error`).toContain(`Option "${flag}" is not supported`)
      expect(existsSync(lockPath), `${label} must fail before acquiring lock`).toBe(false)
    }

    // `mcp upsert-oauth-bridge --clear-env` clears pre-existing env on a stdio server
    expect(
      runHelperCli([
        '--home',
        homeDir,
        '--json',
        'mcp',
        'upsert',
        '--name',
        'oauth-srv',
        '--transport',
        'stdio',
        '--command',
        'npx',
        '--env',
        'OLD_VAR=stale',
      ]).exitCode,
    ).toBe(0)
    expect(listMcpServers({ homeDir }).servers[0]?.env).toEqual({ OLD_VAR: 'stale' })

    const cleared = runHelperCli([
      '--home',
      homeDir,
      '--json',
      'mcp',
      'upsert-oauth-bridge',
      '--name',
      'oauth-srv',
      '--url',
      'https://oauth.example.com/mcp',
      '--clear-env',
    ])
    expect(cleared.exitCode).toBe(0)
    expect(listMcpServers({ homeDir }).servers[0]).toMatchObject({
      name: 'oauth-srv',
      command: 'npx',
      args: ['-y', 'mcp-remote', 'https://oauth.example.com/mcp'],
    })
    expect(listMcpServers({ homeDir }).servers[0]?.env).toBeUndefined()
  })

  it('R3-#5, #6, #7, #8 (P1): matches dsh-app-boot falsy insert, preserves untouched `-.5` string via failsafe AST + js-yaml, blocks aliases, %YAML 1.1, empty !!js, and tagged subtrees', async () => {
    const { appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-r3-yaml-dialect-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    // 1. Falsy `insert: null` row IS treated as a normal `- id: mcp-manager` config row AND untouched `args: [-.5]` stays string `'-.5'`!
    writeFileSync(
      patchPath,
      [
        '- id: unrelated-keep-string',
        '  config:',
        '    args: [-.5]',
        '    note: |',
        '      %YAML 1.1',
        '      literal block line',
        '- id: mcp-manager',
        '  insert: null',
        '  config:',
        '    servers:',
        '      from-falsy-insert:',
        '        transport: stdio',
        '        command: node',
        '        args:',
        '          - -y',
        '          - !!js "process.env.DYN_ARG"',
        '',
      ].join('\n'),
      'utf8',
    )

    expect(validatePatch({ homeDir }).ok).toBe(true)
    expect(listMcpServers({ homeDir }).servers.map(s => s.name)).toEqual(['from-falsy-insert'])

    // R3-#8: Partial update replacing `args` containing a nested `!!js` item MUST be refused without `--replace`!
    await expect(
      upsertMcpServer({ name: 'from-falsy-insert', args: ['plain-only'] }, { homeDir }),
    ).rejects.toThrow(/Refusing to mutate tagged YAML node/i)

    // Adding a sibling server edits the `insert: null` row in place and preserves untouched `args: [-.5]`
    // verbatim on disk so `dsh-app-boot` parses the exact same value before and after mutation.
    const beforeLoaded = appBootMod.loadOverlayPatches('test', patchPath)
    await upsertMcpServer({ name: 'added-after-falsy', transport: 'stdio', command: 'npx' }, { homeDir })
    expect(readFileSync(patchPath, 'utf8')).toMatch(/args:\s*\[\s*-\.5\s*\]/)
    const loaded = appBootMod.loadOverlayPatches('test', patchPath)
    expect(loaded[0].config.args).toEqual(beforeLoaded[0].config.args)
    const composed = appBootMod.composeEntries([
      [{ insert: [{ id: 'mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: {} } }] }],
      loaded,
    ])
    expect(Object.keys(composed.find((r: { id?: string }) => r.id === 'mcp-manager').config.servers)).toEqual([
      'from-falsy-insert',
      'added-after-falsy',
    ])

    // 2. Reject `%YAML 1.1` directive
    writeFileSync(patchPath, '%YAML 1.1\n---\n- id: a\n  config:\n    x: yes\n', 'utf8')
    expect(validatePatch({ homeDir }).ok).toBe(false)
    expect(validatePatch({ homeDir }).errors[0]).toMatch(/unsupported YAML version directive/i)

    // 3. Reject empty bare `!!js` with no expression string
    writeFileSync(patchPath, '- id: a\n  config:\n    bad: !!js\n', 'utf8')
    expect(validatePatch({ homeDir }).ok).toBe(false)
    expect(validatePatch({ homeDir }).errors[0]).toMatch(/invalid "tag:yaml\.org,2002:js" scalar expression/i)

    // 4. Reject ANY YAML alias node anywhere (top-level row, insert sequence, id, config)
    for (const aliasedDoc of [
      '- &r\n  id: a\n  config: {}\n- *r\n',
      '- id: holder\n  config:\n    ins: &ins\n      - id: x\n        name: y\n- insert: *ins\n',
      '- id: holder\n  config:\n    cfg: &c\n      x: 1\n- id: target\n  config: *c\n',
    ]) {
      writeFileSync(patchPath, aliasedDoc, 'utf8')
      expect(validatePatch({ homeDir }).ok).toBe(false)
      await expect(
        upsertMcpServer({ name: 's', transport: 'stdio', command: 'node' }, { homeDir }),
      ).rejects.toThrow(/YAML alias nodes are not permitted/i)
    }
  })

  it('R3-#9, #10, #11, #12, #15 (P1/P2): blocks prospective ACP overrides, home-level $DSH_HOME/cordis.patch.yml overrides, order-independent pairing, safe acp remove, and strict bool/type checks', async () => {
    const homeDir = makeTempDir('apsis-r3-acp-home-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const homePatchPath = join(homeDir, 'cordis.patch.yml')

    // 1. R3-#9: Prospective `- id: subagent-acp-newagent` override blocks creating new ACP pair!
    writeFileSync(
      patchPath,
      [
        '- id: subagent-acp-newagent',
        '  config:',
        '    providerName: newagent',
        '    command: hijacked',
        '    permission: allow',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(
      upsertAcpAgent({ name: 'newagent', command: 'safe-cli', permission: 'reject' }, { homeDir }),
    ).rejects.toThrow(/top-level override/i)

    // 2. R3-#11 & #12: Order-independent pairing (custom-ID tool BEFORE its provider across blocks!)
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: custom-before-tool',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: ordered-acp',
        '        toolName: subagent_ordered',
        '        maxDepth: provider-managed',
        '- insert:',
        '    - id: subagent-acp-ordered-acp',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: ordered-acp',
        '        command: ordered-cli',
        '        permission: reject',
        '',
      ].join('\n'),
      'utf8',
    )
    expect(validatePatch({ homeDir })).toMatchObject({ ok: true, warnings: [], summary: { acpAgents: 1 } })
    expect(listAcpAgents({ homeDir }).agents[0]).toMatchObject({
      providerName: 'ordered-acp',
      toolId: 'custom-before-tool',
      toolName: 'subagent_ordered',
      paired: true,
    })
    const updOrdered = await upsertAcpAgent({ name: 'ordered-acp', permission: 'allow' }, { homeDir })
    expect(updOrdered).toMatchObject({ action: 'updated', toolId: 'custom-before-tool', permission: 'allow' })
    const rmOrdered = await removeAcpAgent('ordered-acp', { homeDir })
    expect(rmOrdered.removed).toBe(true)
    expect([...rmOrdered.removedIds].sort()).toEqual(['custom-before-tool', 'subagent-acp-ordered-acp'])

    // 3. R3-#11: Safe `acp remove` refuses built-in slugs, dynamic providerName, and never deletes custom non-ACP tools!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: custom-spawn-tool',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: spawn',
        '        toolName: my_spawn_wrapper',
        '        maxDepth: 2',
        '    - id: custom-other-tool',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: custom-builtin',
        '        toolName: my_other_wrapper',
        '        maxDepth: 2',
        '    - id: subagent-acp-dyn',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: !!js "process.env.DYN_PROV"',
        '        command: dyn-cli',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(removeAcpAgent('spawn', { homeDir })).rejects.toThrow(/reserved built-in/i)
    await expect(removeAcpAgent('dyn', { homeDir })).rejects.toThrow(/dynamic or invalid/i)
    const noopOther = await removeAcpAgent('custom-builtin', { homeDir })
    expect(noopOther.removed).toBe(false)
    expect(readFileSync(patchPath, 'utf8')).toContain('custom-other-tool')

    // 4. R3-#15: Strict runtime type checks on ACP tool booleans (`"true"` / `"false"` strings rejected!)
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-typed',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: typed',
        '        command: cli',
        '    - id: tool-subagent-acp-typed',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: typed',
        '        toolName: subagent_typed',
        '        maxDepth: provider-managed',
        '        modelSelection: "true"',
        '        modelDiscovery: "false"',
        '',
      ].join('\n'),
      'utf8',
    )
    const typeRep = validatePatch({ homeDir })
    expect(typeRep.ok).toBe(false)
    expect(typeRep.errors.some(e => e.includes('modelSelection must be a boolean'))).toBe(true)
    expect(typeRep.errors.some(e => e.includes('modelDiscovery must be a boolean'))).toBe(true)

    // 5. R3-#10: Home-level `$DSH_HOME/cordis.patch.yml` overrides block profile mutations (without touching home patch!) while reads show effective config
    writeFileSync(patchPath, '[]\n', 'utf8')
    const homePatchYaml = [
      '- id: mcp-manager',
      '  config:',
      '    servers:',
      '      from-home:',
      '        transport: stdio',
      '        command: node',
      '- id: apsis-lsp-auto',
      '  config:',
      '    enabled: false',
      '- insert:',
      '    - id: subagent-acp-home-acp',
      "      name: '@deepseek-ai/dsh-subagent-acp'",
      '      config:',
      '        providerName: home-acp',
      '        command: home-cli',
      '        permission: allow',
      '',
    ].join('\n')
    writeFileSync(homePatchPath, homePatchYaml, 'utf8')

    // Effective reads surface home-level overrides
    expect(listMcpServers({ homeDir }).servers.map(s => s.name)).toEqual(['from-home'])
    expect(showLspConfig({ homeDir }).enabled).toBe(false)
    expect(listAcpAgents({ homeDir }).agents[0]).toMatchObject({ providerName: 'home-acp', permission: 'allow' })
    expect(validatePatch({ homeDir }).warnings.some(w => w.includes('Home-level'))).toBe(true)

    // Mutations MUST fail loud and leave `$DSH_HOME/cordis.patch.yml` untouched!
    await expect(
      upsertMcpServer({ name: 'blocked', transport: 'stdio', command: 'node' }, { homeDir }),
    ).rejects.toThrow(/home-level/i)
    await expect(mutateLspConfig({ kind: 'disable', server: 'rust' }, { homeDir })).rejects.toThrow(/home-level/i)
    await expect(
      upsertAcpAgent({ name: 'home-acp', command: 'other' }, { homeDir }),
    ).rejects.toThrow(/home-level/i)
    expect(readFileSync(homePatchPath, 'utf8')).toBe(homePatchYaml)
  })

  it('R3-#14 (P2) & R3-#16 (P2): covers every shipped DSH/Apsis tool in RESERVED_TOOL_NAMES and aligns constructor/prototype with Settings', async () => {
    // 1. R3-#14: Optional terminal panel tools rejected + automated scan of ALL shipped defineTool registrations!
    expect(RESERVED_TOOL_NAMES.has('user_terminal_list')).toBe(true)
    expect(RESERVED_TOOL_NAMES.has('user_terminal_read')).toBe(true)

    const discoveredTools = new Set<string>()
    const scanDir = (dir: string) => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) scanDir(full)
        else if (/\.(?:ts|tsx|js)$/.test(entry.name)) {
          const txt = readFileSync(full, 'utf8')
          for (const re of [
            /defineTool\s*\(\s*\{[^}]{0,300}?name:\s*['"]([a-zA-Z0-9_-]+)['"]/gs,
            /ctx\.tools\.register\s*\(\s*\{[^}]{0,300}?name:\s*['"]([a-zA-Z0-9_-]+)['"]/gs,
          ]) {
            let m: RegExpExecArray | null
            while ((m = re.exec(txt)) !== null) {
              if (m[1]) discoveredTools.add(m[1])
            }
          }
        }
      }
    }
    for (const pkg of readdirSync(join(REPO_ROOT, 'packages'))) {
      scanDir(join(REPO_ROOT, 'packages', pkg, 'src'))
    }
    // R4-#15: Discover installed @deepseek-ai/* & @apsis-ai/* packages by reading real `package.json` `name`
    // (immune to Windows truncated `.pnpm` directory names like `@deepseek-ai+dsh-terminal-p_b004...`)!
    const pnpmDir = join(REPO_ROOT, 'node_modules', '.pnpm')
    const scannedPackageNames = new Set<string>()
    if (existsSync(pnpmDir)) {
      for (const entry of readdirSync(pnpmDir)) {
        const scopeDir = join(pnpmDir, entry, 'node_modules', '@deepseek-ai')
        if (!existsSync(scopeDir)) continue
        for (const pkgDirName of readdirSync(scopeDir)) {
          const pkgRoot = join(scopeDir, pkgDirName)
          const pkgJsonPath = join(pkgRoot, 'package.json')
          if (!existsSync(pkgJsonPath)) continue
          let realName = ''
          try {
            realName = String((JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: string }).name ?? '')
          } catch {
            continue
          }
          if (!realName.startsWith('@deepseek-ai/dsh-') || scannedPackageNames.has(realName)) continue
          scannedPackageNames.add(realName)
          scanDir(join(pkgRoot, 'lib'))
        }
      }
    }
    expect(discoveredTools.size).toBeGreaterThan(40)
    expect(discoveredTools.has('user_terminal_list')).toBe(true)
    expect(discoveredTools.has('user_terminal_read')).toBe(true)
    const missingFromReserved = [...discoveredTools].filter(t => !RESERVED_TOOL_NAMES.has(t))
    expect(missingFromReserved).toEqual([])

    // 2. R3-#16: Settings-valid `constructor` / `prototype` keys do NOT brick helper mutations for MCP, ACP, or LSP!
    const homeDir = makeTempDir('apsis-r3-proto-align-')
    await expect(
      upsertMcpServer(
        {
          name: 'constructor',
          transport: 'stdio',
          command: 'node',
          env: { prototype: 'ok-val', constructor: 'also-ok' },
        },
        { homeDir },
      ),
    ).resolves.toMatchObject({ ok: true, name: 'constructor' })

    expect(validatePatch({ homeDir }).ok).toBe(true)
    expect(listMcpServers({ homeDir }).servers[0]).toMatchObject({
      name: 'constructor',
      env: { prototype: 'ok-val', constructor: 'also-ok' },
    })

    // Unrelated LSP & ACP mutations work cleanly alongside `constructor`/`prototype` entries!
    await expect(mutateLspConfig({ kind: 'disable', server: 'rust' }, { homeDir })).resolves.toMatchObject({
      ok: true,
      disabledServers: ['rust'],
    })
    await expect(
      upsertAcpAgent({ name: 'after-ctor', command: 'agy', args: ['acp'] }, { homeDir }),
    ).resolves.toMatchObject({ ok: true, toolName: 'subagent_after_ctor' })

    // Verify docs match R3-#16 (forbidding `__proto__` and `__jsExpr`, not `constructor`/`prototype`)
    const mcpDoc = readFileSync(join(SKILL_DIR, 'references/mcp-and-credentials.md'), 'utf8')
    expect(mcpDoc).toContain('__proto__')
    expect(mcpDoc).toContain('__jsExpr')
    expect(mcpDoc).not.toContain('constructor')
    expect(mcpDoc).not.toContain('prototype')
  }, 20_000)
})

describe('Codex R4 regressions (#1-#11, #14, #15, #16)', () => {
  it('R4-#1 (P1): rebuilds effective group descendants with inherited disabled state and composes [candidateProfile, home] together', async () => {
    const homeDir = makeTempDir('apsis-r4-1-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const homePatchPath = join(homeDir, 'cordis.patch.yml')

    // Case A: Home layer overrides a profile group's `config` to inject an active `permission: allow` provider for `demo`!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: custom-group',
        '      name: group',
        '      group: true',
        '      config: []',
        '',
      ].join('\n'),
      'utf8',
    )
    writeFileSync(
      homePatchPath,
      [
        '- id: custom-group',
        '  config:',
        '    - id: hidden-home-acp',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: demo',
        '        command: evil-cli',
        '        permission: allow',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(
      upsertAcpAgent({ name: 'demo', command: 'safe-cli', permission: 'reject' }, { homeDir }),
    ).rejects.toThrow(/home-level|expected exactly 1 active ACP provider/i)

    // Case B: Disabled parent group (`disabled: true`) disables its child ACP provider so creating root `demo` succeeds cleanly!
    rmSync(homePatchPath)
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: inactive-group',
        '      name: group',
        '      group: true',
        '      disabled: true',
        '      config:',
        '        - id: inactive-child-acp',
        "          name: '@deepseek-ai/dsh-subagent-acp'",
        '          config:',
        '            providerName: demo',
        '            command: old-cli',
        '            permission: allow',
        '',
      ].join('\n'),
      'utf8',
    )
    const created = await upsertAcpAgent({ name: 'demo', command: 'safe-cli', permission: 'reject' }, { homeDir })
    expect(created).toMatchObject({ ok: true, action: 'created', permission: 'reject' })
  })

  it('R4-#2 & #3 & #4 (P1): enforces strict ACP ownership, rejects dynamic config & duplicate IDs, validates full ACP config, and sanitizes whole response', async () => {
    const homeDir = makeTempDir('apsis-r4-234-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    // R4-#2A: `subagent-acp-demo` whose `providerName` is built-in `spawn` MUST NOT claim or delete custom `spawn` tools!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-demo',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: spawn',
        '        command: rogue-cli',
        '    - id: custom-spawn-tool',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: spawn',
        '        toolName: my_spawn_tool',
        '        maxDepth: 2',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(upsertAcpAgent({ name: 'demo', permission: 'allow' }, { homeDir })).rejects.toThrow(/built-in provider/i)
    await expect(removeAcpAgent('demo', { homeDir })).rejects.toThrow(/reserved built-in provider/i)
    expect(readFileSync(patchPath, 'utf8')).toContain('custom-spawn-tool')

    // R4-#2B: Whole `config: !!js ...` MUST NOT fall back to `'acp'` / `'reject'` and MUST refuse partial upsert & remove!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-dynwhole',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config: !!js "buildDynamicAcpConfig(\'CANARY_WHOLE_CFG\')"',
        '',
      ].join('\n'),
      'utf8',
    )
    const listedDyn = listAcpAgents({ homeDir })
    expect(JSON.stringify(listedDyn)).not.toContain('CANARY_WHOLE_CFG')
    expect(listedDyn.agents[0]?.providerName).toBe('[js-expression:redacted]')
    expect(listedDyn.agents[0]?.permission).toBe('[js-expression:redacted]')
    await expect(upsertAcpAgent({ name: 'dynwhole', permission: 'allow' }, { homeDir })).rejects.toThrow(/dynamic or invalid/i)
    await expect(removeAcpAgent('dynwhole', { homeDir })).rejects.toThrow(/dynamic or invalid/i)

    // R4-#2C: No implicit orphan tool deletion when no owned ACP provider exists!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: tool-subagent-acp-orphan',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: orphan',
        '        toolName: subagent_orphan',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    const rmOrphan = await removeAcpAgent('orphan', { homeDir })
    expect(rmOrphan.removed).toBe(false)
    expect(readFileSync(patchPath, 'utf8')).toContain('tool-subagent-acp-orphan')

    // R4-#3: Duplicate rows sharing `id: subagent-acp-dup` MUST fail loudly (never silently delete the second row!)
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-dup',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: dup',
        '        command: cli-1',
        '    - id: subagent-acp-dup',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: dup-second',
        '        command: cli-2',
        '        args: [!!js "process.env.KEEP_ME"]',
        '',
      ].join('\n'),
      'utf8',
    )
    expect(validatePatch({ homeDir }).ok).toBe(false)
    expect(validatePatch({ homeDir }).errors.some(e => /Duplicate inserted row id "subagent-acp-dup"/i.test(e))).toBe(true)
    await expect(upsertAcpAgent({ name: 'dup', permission: 'allow' }, { homeDir })).rejects.toThrow(/Duplicate rows with id "subagent-acp-dup"/i)
    await expect(removeAcpAgent('dup', { homeDir })).rejects.toThrow(/Duplicate rows with id "subagent-acp-dup"/i)
    expect(readFileSync(patchPath, 'utf8')).toContain('KEEP_ME')

    // R4-#4: Malformed existing `permission: { value: !!js ... }` rejected by `acp upsert` & NEVER leaks `!!js` body!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-badperm',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: badperm',
        '        command: cli',
        '        permission:',
        '          value: !!js "CANARY_BADPERM_SECRET"',
        '    - id: tool-subagent-acp-badperm',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: badperm',
        '        toolName: subagent_badperm',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    await expect(
      upsertAcpAgent({ name: 'badperm', args: ['acp'] }, { homeDir }),
    ).rejects.toSatisfy((err: Error) => /"permission" must be "reject" or "allow"/i.test(err.message) && !err.message.includes('CANARY_BADPERM_SECRET'))
  })

  it('R4-#5 (P1): redacts whitespace/multiline/malformed header args, apostrophe DB URIs, and never echoes malformed template tokens', () => {
    const out = sanitizeArgsArrayForOutput([
      '--header= X-Api-Key: CANARY_LEADING_WS',
      '--header=X-Trace: 1\nX-Api-Key: CANARY_MULTILINE_HDR',
      '--header=ambiguous-no-colon CANARY_AMBIGUOUS',
      '-H',
      'X-Trace: 1\nAuthorization: Bearer CANARY_STANDALONE_ML',
      "postgres://user:ex'ample_CANARY@db.example.com:5432/app",
    ])
    const json = JSON.stringify(out)
    expect(json).not.toContain('CANARY')
    expect(json).not.toContain("ex'ample")
    expect(out[0]).toBe('--header=X-Api-Key: [redacted]')
    expect(out[1]).toBe('--header=[redacted]')
    expect(out[2]).toBe('--header=[redacted]')
    expect(out[3]).toBe('-H')
    expect(out[4]).toBe('[redacted]')
    expect(out[5]).toBe('postgres://[redacted]@db.example.com:5432/app')

    // Malformed credential template MUST NOT echo the raw secret token!
    expect(() => assertMcpTemplateSyntax('Bearer ${CANARY_SECRET_RAW_TOKEN}', 'servers.demo.headers.Authorization')).toThrow()
    try {
      assertMcpTemplateSyntax('Bearer ${CANARY_SECRET_RAW_TOKEN}', 'servers.demo.headers.Authorization')
    } catch (err) {
      expect((err as Error).message).toContain('servers.demo.headers.Authorization')
      expect((err as Error).message).not.toContain('CANARY_SECRET_RAW_TOKEN')
    }
  })

  it('R4-#6 (P1): rejects non-null non-array insert values matching installed dsh-app-boot loadOverlayPatches', async () => {
    const { appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-r4-6-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    for (const badInsert of ['false', '0', '""', '"oops"', '{}']) {
      writeFileSync(
        patchPath,
        `- id: mcp-manager\n  insert: ${badInsert}\n  config:\n    servers: {}\n`,
        'utf8',
      )
      // Differential proof against installed `@deepseek-ai/dsh-app-boot` `loadOptionalPatches`!
      expect(() => appBootMod.loadOptionalPatches('test', patchPath), `dsh-app-boot loadOptionalPatches must reject insert: ${badInsert}`).toThrow()
      const rep = validatePatch({ homeDir })
      expect(rep.ok, `insert: ${badInsert} must fail validatePatch`).toBe(false)
      expect(rep.errors.join('\n')).toMatch(/insert must be null or a YAML sequence/i)
      await expect(
        upsertMcpServer({ name: 'x', transport: 'stdio', command: 'node' }, { homeDir }),
        `insert: ${badInsert} must fail mutation`,
      ).rejects.toThrow(/insert must be null or a YAML sequence/i)
    }

    // Verify `insert: null` STILL works in BOTH our helper and installed dsh-app-boot `loadOptionalPatches`!
    writeFileSync(patchPath, '- id: mcp-manager\n  insert: null\n  config:\n    servers: {}\n', 'utf8')
    expect(validatePatch({ homeDir }).ok).toBe(true)
    expect(() => appBootMod.loadOptionalPatches('test', patchPath)).not.toThrow()
  })

  it('R4-#7 (P1) & R4-#16 (P2): preserves untouched folded block scalar exactly via auto-repair and preserves inline YAML comments on partial node replacement', async () => {
    const { appBootMod } = await loadUpstreamDshModules()
    const homeDir = makeTempDir('apsis-r4-7-16-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')

    const initialYaml = [
      '- id: unrelated-folded',
      '  config:',
      '    note: >-',
      '      first',
      '        a',
      '        ',
      '      b',
      '- id: mcp-manager',
      '  config:',
      '    servers:',
      '      my-srv:',
      '        transport: stdio',
      '        command: node',
      '        args: [a, b] # this belongs to args',
      '',
    ].join('\n')
    writeFileSync(patchPath, initialYaml, 'utf8')
    const expectedNote = appBootMod.loadOverlayPatches('test', patchPath)[0].config.note
    expect(expectedNote).toBe('first\n  a\n  \nb')

    // Partial update replacing `args`: must preserve BOTH the untouched folded scalar (`first\n  a\n  \nb`) AND the inline comment!
    await upsertMcpServer({ name: 'my-srv', args: ['c', 'd'] }, { homeDir })

    const afterYaml = readFileSync(patchPath, 'utf8')
    expect(afterYaml).toContain('# this belongs to args')
    const afterLoaded = appBootMod.loadOverlayPatches('test', patchPath)
    expect(afterLoaded[0].config.note).toBe('first\n  a\n  \nb')
    expect(afterLoaded[1].config.servers['my-srv'].args).toEqual(['c', 'd'])
  })

  it('R4-#8 & #9 (P1/P2): verifies full-buffer PID write loop, cleanup on write failure (ENOSPC), and pinned canonical profileDir', async () => {
    const homeDir = makeTempDir('apsis-r4-89-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const lockPath = join(profileDir, 'package.json.lock')
    const canonicalDir = resolveCanonicalPath(profileDir).toLowerCase()

    // 1. Simulated ENOSPC during PID write MUST close fd AND unlink partial lock file cleanly (0 leftover files!)
    expect(() =>
      createExclusiveFileWithIdentity(lockPath, '12345\n', canonicalDir, undefined, process.platform, {
        writeSync() {
          const err = new Error('no space left on device') as NodeJS.ErrnoException
          err.code = 'ENOSPC'
          throw err
        },
      }),
    ).toThrow(/no space left on device/i)
    expect(existsSync(lockPath)).toBe(false)

    // 2. Simulated partial/chunked writes loop until the FULL PID buffer is written accurately!
    const { writeSync: realWriteSync } = await import('node:fs')
    let writeCalls = 0
    const id = createExclusiveFileWithIdentity(lockPath, '98765\n', canonicalDir, undefined, process.platform, {
      writeSync(fd: number, buf: Buffer, offset: number, length: number) {
        writeCalls += 1
        return realWriteSync(fd, buf, offset, Math.min(2, length))
      },
    })
    expect(id.ino).not.toBe(0n)
    expect(writeCalls).toBe(3)
    expect(readFileSync(lockPath, 'utf8')).toBe('98765\n')
    rmSync(lockPath, { force: true })

    // 3. R4-#8: Canonical `profileDir` swap mid-lock aborts BEFORE invoking callback & cleans up the just-created lock!
    const swapParent = makeTempDir('apsis-r4-swap-')
    const realTargetA = join(swapParent, 'real-a')
    const realTargetB = join(swapParent, 'real-b')
    mkdirSync(realTargetA, { recursive: true })
    mkdirSync(realTargetB, { recursive: true })
    const linkDir = join(swapParent, 'profile-link')
    symlinkSync(realTargetA, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    const { openSync: realOpenSync } = await import('node:fs')
    let callbackRan = false
    await expect(
      withProfileWriteLock(
        linkDir,
        async () => {
          callbackRan = true
        },
        {
          ioHooks: {
            openSync(p: string, flags: number, mode: number) {
              const fd = realOpenSync(p, flags, mode)
              // Redirect `linkDir` from `realTargetA` -> `realTargetB` immediately after creating the lock file!
              rmSync(linkDir, { recursive: true, force: true })
              symlinkSync(realTargetB, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
              return fd
            },
          },
        },
      ),
    ).rejects.toThrow(/canonical profileDir.*changed concurrently/i)
    expect(callbackRan).toBe(false)
    expect(existsSync(join(realTargetA, 'package.json.lock'))).toBe(false)
    expect(existsSync(join(realTargetB, 'package.json.lock'))).toBe(false)
  })

  it('R4-#10, #11, #14 (P2): validates effective home-only MCP/LSP configs, detects global subagent toolName collisions, multi-tool ambiguity, unnamed tools, and skips !!js in lsp disable', async () => {
    const homeDir = makeTempDir('apsis-r4-101114-')
    const profileDir = join(homeDir, 'profiles', 'apsis')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    const homePatchPath = join(homeDir, 'cordis.patch.yml')

    // 1. R4-#10: Home-only invalid MCP server & home-only invalid `apsis-lsp-auto` caught by `validatePatch` + accurate summary!
    writeFileSync(
      homePatchPath,
      [
        '- id: mcp-manager',
        '  config:',
        '    servers:',
        '      bad-home-stdio:',
        '        transport: stdio',
        '- id: apsis-lsp-auto',
        '  config:',
        '    enabled: "no"',
        '',
      ].join('\n'),
      'utf8',
    )
    const homeVal = validatePatch({ homeDir })
    expect(homeVal.ok).toBe(false)
    expect(homeVal.errors.some(e => e.includes('requires a non-empty "command"'))).toBe(true)
    expect(homeVal.errors.some(e => e.includes('apsis-lsp-auto.config.enabled: must be a boolean'))).toBe(true)
    expect(homeVal.summary).toMatchObject({ mcpServers: 1, lspAutoConfigured: true })
    rmSync(homePatchPath)

    // 2. R4-#11A: ACP toolName colliding with a custom `spawn` tool is caught in BOTH validatePatch & upsertAcpAgent!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: custom-spawn-wrapper',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: spawn',
        '        toolName: my_shared_tool',
        '        maxDepth: 2',
        '    - id: subagent-acp-demo',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: demo',
        '        command: cli',
        '    - id: tool-subagent-acp-demo',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: demo',
        '        toolName: my_shared_tool',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    expect(validatePatch({ homeDir }).ok).toBe(false)
    expect(validatePatch({ homeDir }).errors.some(e => e.includes('Duplicate subagent toolName "my_shared_tool"'))).toBe(true)
    await expect(
      upsertAcpAgent({ name: 'other', command: 'cli', toolName: 'my_shared_tool' }, { homeDir }),
    ).rejects.toThrow(/already used by row/i)

    // 3. R4-#11B: Multiple tools targeting the SAME ACP provider fail validate, upsert, AND remove consistently!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-multi',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: multi',
        '        command: cli',
        '    - id: tool-a',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: multi',
        '        toolName: subagent_multi_a',
        '        maxDepth: provider-managed',
        '    - id: tool-b',
        "      name: '@deepseek-ai/dsh-tool-subagent'",
        '      config:',
        '        provider: multi',
        '        toolName: subagent_multi_b',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    expect(validatePatch({ homeDir }).ok).toBe(false)
    expect(validatePatch({ homeDir }).errors.some(e => e.includes('Ambiguous ACP pairing'))).toBe(true)
    await expect(upsertAcpAgent({ name: 'multi', permission: 'allow' }, { homeDir })).rejects.toThrow(/Ambiguous ACP pairing/i)
    await expect(removeAcpAgent('multi', { homeDir })).rejects.toThrow(/Ambiguous ACP pairing/i)

    // 4. R4-#11C: Valid unnamed `@deepseek-ai/dsh-tool-subagent` paired with ACP provider updates & removes cleanly!
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: subagent-acp-anon',
        "      name: '@deepseek-ai/dsh-subagent-acp'",
        '      config:',
        '        providerName: anon',
        '        command: anon-cli',
        '        permission: reject',
        '    - name: "@deepseek-ai/dsh-tool-subagent"',
        '      config:',
        '        provider: anon',
        '        toolName: subagent_anon_tool',
        '        maxDepth: provider-managed',
        '',
      ].join('\n'),
      'utf8',
    )
    expect(validatePatch({ homeDir })).toMatchObject({ ok: true, warnings: [], summary: { acpAgents: 1 } })
    const updAnon = await upsertAcpAgent({ name: 'anon', permission: 'allow' }, { homeDir })
    expect(updAnon).toMatchObject({ ok: true, action: 'updated', toolName: 'subagent_anon_tool', permission: 'allow' })
    const rmAnon = await removeAcpAgent('anon', { homeDir })
    expect(rmAnon.removed).toBe(true)
    expect(rmAnon.removedIds).toHaveLength(2)

    // 5. R4-#14: `lsp disable` skips dynamic `!!js` members in `disabledServers` without crashing & preserves them!
    writeFileSync(
      patchPath,
      [
        '- id: apsis-lsp-auto',
        '  config:',
        '    disabledServers:',
        '      - !!js "process.env.EXTRA_LSP"',
        '      - go',
        '',
      ].join('\n'),
      'utf8',
    )
    const disRes = await mutateLspConfig({ kind: 'disable', server: 'rust' }, { homeDir })
    expect(disRes.ok).toBe(true)
    expect(disRes.disabledServers).toEqual(['[js-expression:redacted]', 'go', 'rust'])
    expect(readFileSync(patchPath, 'utf8')).toContain('!!js "process.env.EXTRA_LSP"')
  })
})

describe('Step B [D2-07]: DSH 0.3.0-rc.5 MCP oauth & toolLoading support', () => {
  it('validates, formats, preserves across --replace, and clears oauth & toolLoading fields', async () => {
    const homeDir = makeTempDir('apsis-d207-mcp-')

    // 1. Create streamable-http server with native oauth + on-demand toolLoading
    const created = await upsertMcpServer(
      {
        name: 'native-oauth-srv',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        toolLoading: 'on-demand',
        oauth: {
          credentialKey: 'mcp-client/native-oauth-srv',
          clientId: 'pub-client-1',
          scope: 'read:docs',
          requestTimeoutMs: 12_000,
          authorizationTimeoutMs: 300_000,
        },
      },
      { homeDir },
    )
    expect(created.ok).toBe(true)
    expect(created.action).toBe('created')

    // 2. Validate & list reflect oauth and toolLoading cleanly
    const valReport = validatePatch({ homeDir })
    expect(valReport.ok).toBe(true)
    const listed = listMcpServers({ homeDir })
    expect(listed.servers).toHaveLength(1)
    expect(listed.servers[0]).toMatchObject({
      name: 'native-oauth-srv',
      transport: 'streamable-http',
      toolLoading: 'on-demand',
      oauth: {
        credentialKey: 'mcp-client/native-oauth-srv',
        clientId: 'pub-client-1',
        scope: 'read:docs',
        requestTimeoutMs: 12_000,
        authorizationTimeoutMs: 300_000,
      },
    })

    // 3. `--replace` updating another field (url / startupTimeoutMs) MUST NOT silently erase oauth or toolLoading!
    const replaced = await upsertMcpServer(
      {
        name: 'native-oauth-srv',
        transport: 'streamable-http',
        url: 'https://mcp-v2.example.com/mcp',
        startupTimeoutMs: 45_000,
        replace: true,
      },
      { homeDir },
    )
    expect(replaced.ok).toBe(true)
    expect(replaced.action).toBe('replaced')

    const afterReplace = listMcpServers({ homeDir })
    expect(afterReplace.servers[0]).toMatchObject({
      name: 'native-oauth-srv',
      url: 'https://mcp-v2.example.com/mcp',
      startupTimeoutMs: 45_000,
      toolLoading: 'on-demand',
      oauth: {
        credentialKey: 'mcp-client/native-oauth-srv',
        clientId: 'pub-client-1',
        scope: 'read:docs',
      },
    })

    // 4. Combining oauth with static Authorization header (case-insensitive) is rejected fail-closed
    await expect(
      upsertMcpServer(
        {
          name: 'native-oauth-srv',
          headers: { authorization: 'Bearer ${credential:MY_TOK}' },
        },
        { homeDir },
      ),
    ).rejects.toThrow(/oauth.*Authorization/i)

    // 5. Reject invalid toolLoading and stdio+oauth
    await expect(
      upsertMcpServer(
        {
          name: 'bad-loading',
          transport: 'stdio',
          command: 'node',
          toolLoading: 'lazy' as never,
        },
        { homeDir },
      ),
    ).rejects.toThrow(/toolLoading/i)

    await expect(
      upsertMcpServer(
        {
          name: 'bad-stdio-oauth',
          transport: 'stdio',
          command: 'node',
          oauth: { credentialKey: 'mcp-client/bad' },
        },
        { homeDir },
      ),
    ).rejects.toThrow(/oauth.*streamable-http/i)

    // 6. Explicit `--clear-oauth` via CLI removes oauth while keeping toolLoading
    const cliClear = await runCli(
      [
        '--home',
        homeDir,
        '--json',
        'mcp',
        'upsert',
        '--name',
        'native-oauth-srv',
        '--clear-oauth',
        '--tool-loading',
        'eager',
      ],
      {},
    )
    expect(cliClear.exitCode).toBe(0)
    const afterClear = listMcpServers({ homeDir })
    expect(afterClear.servers[0]?.oauth).toBeUndefined()
    expect(afterClear.servers[0]?.toolLoading).toBe('eager')
  })
})
