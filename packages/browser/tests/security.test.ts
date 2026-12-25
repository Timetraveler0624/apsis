import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildDeepActiveElementExpression,
  buildManagedBrowserArgs,
  buildPageHasNonEmptyPasswordExpression,
  buildSafeEvalExpression,
  discoverBrowserExecutable,
  extractWindowsUserDataDir,
  formatSafeCdpEndpoint,
  hasBlockedPasswordEvalPattern,
  isSensitiveCredentialDescriptor,
  launchManagedBrowser,
  matchesWindowsOrphanBrowserProcess,
  resolveConfinedWorkspaceFile,
  sanitizeCdpErrorMessage,
  terminateBrowserProcess,
  tryReadFreshDevToolsActivePort,
  validateCustomCdpUrl,
  validateInterceptedRequestUrl,
  validateNavigationUrl,
} from '../src/index.js'

const tempDirs: string[] = []
function makeTempDir(prefix = 'apsis-browser-sec-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // Ignore Windows cleanup race
    }
  }
})

describe('@apsis-ai/browser security guards & Chrome discovery', () => {
  it('validates navigation URLs strictly: allows http/https/about:blank and user dev ports while blocking Apsis port, local schemes, and cloud metadata IPs', () => {
    const opts = { blockedLocalPorts: [3180] }

    // Allowed targets
    expect(validateNavigationUrl('https://example.com/docs', opts)).toEqual({
      ok: true,
      normalizedUrl: 'https://example.com/docs',
    })
    expect(validateNavigationUrl('http://localhost:3000/app', opts)).toEqual({
      ok: true,
      normalizedUrl: 'http://localhost:3000/app',
    })
    expect(validateNavigationUrl('http://127.0.0.1:5173/', opts)).toEqual({
      ok: true,
      normalizedUrl: 'http://127.0.0.1:5173/',
    })
    expect(validateNavigationUrl('about:blank', opts)).toEqual({
      ok: true,
      normalizedUrl: 'about:blank',
    })

    // Blocked Apsis host loopback port across all loopback spellings
    for (const blocked of [
      'http://127.0.0.1:3180/',
      'http://127.0.0.1:3180/api/apsis/memory/snapshot',
      'http://localhost:3180/',
      'http://sub.localhost:3180/',
      'http://[::1]:3180/',
      'http://0.0.0.0:3180/',
      'http://127.0.0.2:3180/',
      'http://[::ffff:127.0.0.1]:3180/',
    ]) {
      const res = validateNavigationUrl(blocked, opts)
      expect(res.ok, `expected ${blocked} to be blocked`).toBe(false)
      if (!res.ok) expect(res.code).toBe('BLOCKED_APSIS_HOST')
    }

    // Blocked schemes
    for (const badScheme of [
      'file:///etc/passwd',
      'file:///C:/Windows/win.ini',
      'chrome://settings',
      'edge://flags',
      'chrome-extension://abcdefghijklmnop/index.html',
      'devtools://devtools/bundled/inspector.html',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'blob:https://example.com/123',
      'view-source:https://example.com',
      'ftp://example.com/file.txt',
    ]) {
      const res = validateNavigationUrl(badScheme, opts)
      expect(res.ok, `expected ${badScheme} to be blocked`).toBe(false)
      if (!res.ok) expect(res.code).toBe('BLOCKED_SCHEME')
    }

    // Blocked cloud metadata hosts (including hex IPv4 and IPv4-mapped IPv6)
    for (const metaUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'http://0xa9fea9fe/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://100.100.100.200/latest/meta-data/',
    ]) {
      const res = validateNavigationUrl(metaUrl, opts)
      expect(res.ok, `expected ${metaUrl} to be blocked`).toBe(false)
      if (!res.ok) expect(res.code).toBe('BLOCKED_METADATA_HOST')
    }

    // Malformed & control characters
    expect(validateNavigationUrl('', opts).ok).toBe(false)
    expect(validateNavigationUrl('not-a-url', opts).ok).toBe(false)
    expect(validateNavigationUrl('https://example.com/\nfoo', opts).ok).toBe(false)
  })

  it('enforces validateInterceptedRequestUrl for CDP Fetch.requestPaused (strict on Document, safe subresource data/blob allowed while blocking Apsis port, metadata, and file://)', () => {
    const opts = { blockedLocalPorts: [3180] }

    // Document requests follow strict navigation rules (data:/blob: blocked for Document)
    expect(validateInterceptedRequestUrl('https://example.com/', 'Document', opts).ok).toBe(true)
    expect(validateInterceptedRequestUrl('data:text/html,<h1>x</h1>', 'Document', opts).ok).toBe(false)
    expect(validateInterceptedRequestUrl('http://127.0.0.1:3180/api/apsis/browser/snapshot', 'Document', opts).ok).toBe(false)

    // Subresources allow safe inline data:/blob: images/fonts
    expect(validateInterceptedRequestUrl('data:image/png;base64,AAAA', 'Image', opts).ok).toBe(true)
    expect(validateInterceptedRequestUrl('blob:https://example.com/uuid-1', 'Script', opts).ok).toBe(true)
    expect(validateInterceptedRequestUrl('https://cdn.example.com/app.js', 'Script', opts).ok).toBe(true)

    // Subresources STILL hard-block Apsis loopback port, cloud metadata, and file:// / chrome://
    expect(validateInterceptedRequestUrl('http://127.0.0.1:3180/api/apsis/memory/snapshot', 'XHR', opts).ok).toBe(false)
    expect(validateInterceptedRequestUrl('http://localhost:3180/api/apsis/stream', 'Fetch', opts).ok).toBe(false)
    expect(validateInterceptedRequestUrl('http://169.254.169.254/latest/meta-data/', 'Fetch', opts).ok).toBe(false)
    expect(validateInterceptedRequestUrl('file:///etc/passwd', 'Fetch', opts).ok).toBe(false)
    expect(validateInterceptedRequestUrl('chrome://settings', 'Image', opts).ok).toBe(false)
  })

  it('validates customCdpUrl setting cleanly', () => {
    expect(validateCustomCdpUrl('')).toEqual({ ok: true, normalizedUrl: '' })
    expect(validateCustomCdpUrl('   ')).toEqual({ ok: true, normalizedUrl: '' })
    expect(validateCustomCdpUrl('http://127.0.0.1:9223/')).toEqual({
      ok: true,
      normalizedUrl: 'http://127.0.0.1:9223',
    })
    expect(validateCustomCdpUrl('ws://127.0.0.1:9223/devtools/browser/abc')).toEqual({
      ok: true,
      normalizedUrl: 'ws://127.0.0.1:9223/devtools/browser/abc',
    })
    expect(validateCustomCdpUrl('file:///tmp/socket').ok).toBe(false)
    expect(validateCustomCdpUrl('ftp://127.0.0.1:9223').ok).toBe(false)
    const malformed = validateCustomCdpUrl('bad url?token=secret123')
    expect(malformed.ok).toBe(false)
    if (!malformed.ok) expect(malformed.reason).not.toContain('secret123')

    // [D3-07] Block cloud metadata hosts and Apsis loopback ports in customCdpUrl
    expect(validateCustomCdpUrl('http://169.254.169.254/latest/meta-data/').ok).toBe(false)
    expect(validateCustomCdpUrl('ws://[fd00:ec2::254]:80/cdp').ok).toBe(false)
    expect(validateCustomCdpUrl('http://127.0.0.1:3180', { blockedLocalPorts: [3180] }).ok).toBe(false)
    expect(validateCustomCdpUrl('ws://localhost:3180/devtools/browser/x', { blockedLocalPorts: [3180] }).ok).toBe(false)
    expect(validateCustomCdpUrl('http://127.0.0.1:9223', { blockedLocalPorts: [3180] }).ok).toBe(true)

    // [B03] Safe CDP endpoint formatting & error scrubbing
    expect(formatSafeCdpEndpoint('wss://alice:pw@cdp.example.com:9443/path?token=xyz#hash')).toBe(
      'wss://cdp.example.com:9443',
    )
    expect(
      sanitizeCdpErrorMessage(
        new Error('Handshake failed for https://u:p@host.example:9222/json/version?key=SECRET'),
      ),
    ).toBe('Handshake failed for https://host.example:9222')
  })

  it('[B05 / D3-23] matches Windows orphan browser processes strictly by exact normalized --user-data-dir arg (rejecting shared prefixes, handling spaces and early launcher exit)', async () => {
    const profileDir = 'C:\\Users\\My User\\.apsis\\browser-profile'
    expect(
      extractWindowsUserDataDir(
        `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=C:\\Users\\My User\\.apsis\\browser-profile" --headless=new`,
      ),
    ).toBe(profileDir)
    expect(
      extractWindowsUserDataDir(
        `msedge.exe --user-data-dir="C:\\Users\\My User\\.apsis\\browser-profile\\" about:blank`,
      ),
    ).toBe(`${profileDir}\\`)

    // Exact match (case-insensitive, trailing slash / forward slash normalized)
    expect(
      matchesWindowsOrphanBrowserProcess(
        {
          name: 'chrome.exe',
          commandLine: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=c:/users/my user/.apsis/browser-profile/"`,
        },
        profileDir,
      ),
    ).toBe(true)

    // Shared prefix sibling directory MUST NOT match!
    expect(
      matchesWindowsOrphanBrowserProcess(
        {
          name: 'chrome.exe',
          commandLine: `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "--user-data-dir=C:\\Users\\My User\\.apsis\\browser-profile-other"`,
        },
        profileDir,
      ),
    ).toBe(false)

    // Non-Chromium process MUST NOT match
    expect(
      matchesWindowsOrphanBrowserProcess(
        {
          name: 'node.exe',
          commandLine: `node.exe --user-data-dir="${profileDir}"`,
        },
        profileDir,
      ),
    ).toBe(false)

    // End-to-end terminateBrowserProcess on win32 when launcher stub already exited (exitCode=0)
    const killedPids: number[] = []
    await terminateBrowserProcess(
      { pid: 4001, exitCode: 0, killed: false } as unknown as ChildProcess,
      undefined,
      {
        platform: 'win32',
        profileDir,
        listWindowsProcesses: async () => [
          {
            processId: 8001,
            name: 'msedge.exe',
            commandLine: `"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" "--user-data-dir=${profileDir}" --remote-debugging-port=0`,
          },
          {
            processId: 8002,
            name: 'msedge.exe',
            commandLine: `"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" "--user-data-dir=${profileDir}-sibling"`,
          },
        ],
        killWindowsPid: async pid => {
          killedPids.push(pid)
        },
      },
    )
    expect(killedPids).toEqual([8001])
  })

  it('confines upload file paths to workspaceRoot via realpathSync (blocking ../ traversal, directories, and escaping symlinks)', () => {
    const outer = makeTempDir('apsis-upload-outer-')
    const workspace = join(outer, 'workspace')
    const nested = join(workspace, 'docs')
    mkdirSync(nested, { recursive: true })
    const allowedFile = join(nested, 'report.txt')
    const outsideFile = join(outer, 'secret.txt')
    writeFileSync(allowedFile, 'safe content', 'utf8')
    writeFileSync(outsideFile, 'top secret', 'utf8')

    // Valid relative & nested files inside workspaceRoot succeed
    const okRes = resolveConfinedWorkspaceFile('docs/report.txt', workspace)
    expect(okRes.ok).toBe(true)
    if (okRes.ok) expect(okRes.realPath.endsWith('report.txt')).toBe(true)

    // Path traversal escaping workspaceRoot is blocked
    const escapeRes = resolveConfinedWorkspaceFile('../secret.txt', workspace)
    expect(escapeRes.ok).toBe(false)

    // Absolute outside file is blocked
    const absOutside = resolveConfinedWorkspaceFile(outsideFile, workspace)
    expect(absOutside.ok).toBe(false)

    // Directory is rejected (must be a regular file)
    const dirRes = resolveConfinedWorkspaceFile('docs', workspace)
    expect(dirRes.ok).toBe(false)

    // Non-existent file is rejected
    const missingRes = resolveConfinedWorkspaceFile('docs/missing.txt', workspace)
    expect(missingRes.ok).toBe(false)

    // Symlink pointing outside workspaceRoot is rejected via realpathSync (best-effort on Windows without symlink privilege)
    const linkPath = join(workspace, 'sneaky-link.txt')
    let linkCreated = false
    try {
      symlinkSync(outsideFile, linkPath)
      linkCreated = true
    } catch {
      // Unprivileged Windows may disallow file symlinks
    }
    if (linkCreated) {
      const linkRes = resolveConfinedWorkspaceFile(linkPath, workspace)
      expect(linkRes.ok).toBe(false)
    }
  })

  it('hard-refuses password and sensitive credential descriptors without false-positiving normal inputs', () => {
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'password' }).sensitive).toBe(true)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', autocomplete: 'current-password' }).sensitive).toBe(true)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', autocomplete: 'one-time-code' }).sensitive).toBe(true)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', autocomplete: 'cc-csc' }).sensitive).toBe(true)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', name: 'user_password' }).sensitive).toBe(true)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', id: 'login-passwd' }).sensitive).toBe(true)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', placeholder: '请输入登录密码' }).sensitive).toBe(true)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', ariaLabel: '安全口令' }).sensitive).toBe(true)

    // Harmless fields MUST remain allowed
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', name: 'username' }).sensitive).toBe(false)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'email', autocomplete: 'email' }).sensitive).toBe(false)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'search', placeholder: 'Search documentation' }).sensitive).toBe(false)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', name: 'compass' }).sensitive).toBe(false)
    expect(isSensitiveCredentialDescriptor({ tag: 'input', type: 'text', placeholder: 'Boarding pass number' }).sensitive).toBe(false)
  })

  it('detects deep active element across open Shadow DOM & same-origin iframes and detects non-empty password fields for eval pre-flight', () => {
    class MockEl {
      nodeType = 1
      tagName: string
      attrs: Record<string, string>
      value: string
      shadowRoot: { activeElement?: MockEl; querySelectorAll?: (sel: string) => MockEl[] } | null = null
      contentDocument: { activeElement?: MockEl; querySelectorAll?: (sel: string) => MockEl[] } | null = null
      constructor(tag: string, attrs: Record<string, string>, value = '') {
        this.tagName = tag.toUpperCase()
        this.attrs = attrs
        this.value = value
      }
      getAttribute(k: string): string | null {
        return this.attrs[k.toLowerCase()] ?? null
      }
      get id(): string {
        return this.attrs.id ?? ''
      }
      get type(): string {
        return this.attrs.type ?? ''
      }
    }

    const innerShadowPwd = new MockEl('input', { type: 'password', name: 'pw' }, 'secret-shadow')
    const shadowHost = new MockEl('div', {})
    shadowHost.shadowRoot = {
      activeElement: innerShadowPwd,
      querySelectorAll: () => [innerShadowPwd],
    }

    const iframePwd = new MockEl('input', { type: 'password' }, 'secret-iframe')
    const iframeEl = new MockEl('iframe', {})
    iframeEl.contentDocument = {
      activeElement: iframePwd,
      querySelectorAll: () => [iframePwd],
    }

    // Deep active element pierces open ShadowRoot
    const deepFromShadow = vm.runInNewContext(`(${buildDeepActiveElementExpression()})(document)`, {
      document: { activeElement: shadowHost },
    })
    expect(deepFromShadow).toBe(innerShadowPwd)

    // Deep active element pierces same-origin iframe
    const deepFromIframe = vm.runInNewContext(`(${buildDeepActiveElementExpression()})(document)`, {
      document: { activeElement: iframeEl },
    })
    expect(deepFromIframe).toBe(iframePwd)

    // Non-empty password detector returns true for ShadowRoot password
    const hasShadowPwd = vm.runInNewContext(buildPageHasNonEmptyPasswordExpression(), {
      document: { querySelectorAll: () => [shadowHost] },
    })
    expect(hasShadowPwd).toBe(true)

    // Non-empty password detector returns true for iframe password
    const hasIframePwd = vm.runInNewContext(buildPageHasNonEmptyPasswordExpression(), {
      document: { querySelectorAll: () => [iframeEl] },
    })
    expect(hasIframePwd).toBe(true)

    // Empty password field returns false (safe to eval)
    const emptyPwd = new MockEl('input', { type: 'password' }, '')
    const normalInput = new MockEl('input', { type: 'text' }, 'alice')
    const hasEmptyPwd = vm.runInNewContext(buildPageHasNonEmptyPasswordExpression(), {
      document: { querySelectorAll: () => [emptyPwd, normalInput] },
    })
    expect(hasEmptyPwd).toBe(false)
  })

  it('blocks direct password exfiltration patterns and masks password .value inside buildSafeEvalExpression', async () => {
    expect(hasBlockedPasswordEvalPattern("document.querySelector('input[type=\"password\"]').value")).toBe(true)
    expect(hasBlockedPasswordEvalPattern('document.title')).toBe(false)

    class FakeElement {
      nodeType = 1
      tagName: string
      private attrs: Record<string, string>
      id: string
      constructor(tag: string, attrs: Record<string, string>) {
        this.tagName = tag.toUpperCase()
        this.attrs = attrs
        this.id = attrs.id ?? ''
      }
      getAttribute(k: string): string | null {
        return this.attrs[k.toLowerCase()] ?? null
      }
    }
    class FakeHTMLInputElement extends FakeElement {
      private _val: string
      private _type: string
      constructor(attrs: Record<string, string>, val: string) {
        super('input', attrs)
        this._val = val
        this._type = attrs.type ?? 'text'
      }
      get value(): string {
        return this._val
      }
      set value(v: string) {
        this._val = v
      }
      get defaultValue(): string {
        return this._val
      }
      set defaultValue(v: string) {
        this._val = v
      }
      get type(): string {
        return this._type
      }
      set type(v: string) {
        this._type = v
      }
    }

    const pwdInput = new FakeHTMLInputElement({ type: 'password', name: 'p' }, 'SuperSecret123!')
    const userInput = new FakeHTMLInputElement({ type: 'text', name: 'u' }, 'alice')
    const origValDesc = Object.getOwnPropertyDescriptor(FakeHTMLInputElement.prototype, 'value')

    const runInMockDom = async (script: string) => {
      const expr = buildSafeEvalExpression(script)
      return (await vm.runInNewContext(expr, {
        document: { querySelectorAll: () => [pwdInput, userInput] },
        Element: FakeElement,
        HTMLInputElement: FakeHTMLInputElement,
      })) as { value: unknown; passwordReadMasked: boolean }
    }

    const res = await runInMockDom(
      'const all = document.querySelectorAll("input"); return { p: all[0].value, u: all[1].value };',
    )
    expect(res.passwordReadMasked).toBe(true)
    expect(res.value).toEqual({ p: '[protected]', u: 'alice' })

    await expect(
      runInMockDom('const all = document.querySelectorAll("input"); all[0].type = "text"; return all[0].value;'),
    ).rejects.toThrow(/blocked/i)

    const afterValDesc = Object.getOwnPropertyDescriptor(FakeHTMLInputElement.prototype, 'value')
    expect(afterValDesc?.get).toBe(origValDesc?.get)
    expect(pwdInput.value).toBe('SuperSecret123!')
  })

  it('ignores stale DevToolsActivePort files and tolerates Windows launcher stub exit(0) while polling', async () => {
    const profileDir = makeTempDir('apsis-browser-port-')
    const portFile = join(profileDir, 'DevToolsActivePort')
    writeFileSync(portFile, '9222\n/devtools/browser/stale-id\n', 'utf8')
    const oldTime = new Date(Date.now() - 60_000)
    utimesSync(portFile, oldTime, oldTime)

    // Stale file older than launchStartedAt MUST be ignored
    expect(tryReadFreshDevToolsActivePort(profileDir, Date.now() - 1000)).toBeNull()

    // Fresh launch deletes stale DevToolsActivePort, tolerates win32 exit(0), and reads newly written port file!
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null as number | null,
      killed: false,
      stderr: new EventEmitter(),
      stdout: new EventEmitter(),
    })

    const launched = await launchManagedBrowser({
      executablePath: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      executableLabel: 'Microsoft Edge',
      profileDir,
      headless: false,
      viewport: { width: 1280, height: 800 },
      startupTimeoutMs: 2000,
      platform: 'win32',
      spawnFn: () => {
        // Simulate Windows stub exiting 0 immediately, followed 40ms later by real browser writing DevToolsActivePort
        setTimeout(() => {
          fakeChild.exitCode = 0
          fakeChild.emit('exit', 0, null)
        }, 10)
        setTimeout(() => {
          writeFileSync(portFile, '54321\n/devtools/browser/fresh-win32-id\n', 'utf8')
        }, 45)
        return fakeChild as unknown as ChildProcess
      },
    })

    expect(launched.wsUrl).toBe('ws://127.0.0.1:54321/devtools/browser/fresh-win32-id')
  })

  it('discovers Chrome/Edge/Brave across platforms and constructs isolated profile launch args', () => {
    const winFound = discoverBrowserExecutable(undefined, {
      platform: 'win32',
      env: { 'PROGRAMFILES(X86)': 'C:\\Program Files (x86)' },
      exists: p => p.toLowerCase().endsWith('msedge.exe'),
    })
    expect(winFound.label).toBe('Microsoft Edge')

    const macFound = discoverBrowserExecutable(undefined, {
      platform: 'darwin',
      env: {},
      exists: p => p.includes('Google Chrome.app'),
    })
    expect(macFound.label).toBe('Google Chrome')

    const linuxFound = discoverBrowserExecutable(undefined, {
      platform: 'linux',
      env: {},
      exists: p => p === '/usr/local/bin/brave-browser',
      which: cmd => (cmd === 'brave-browser' ? '/usr/local/bin/brave-browser' : null),
    })
    expect(linuxFound.label).toBe('Brave')

    expect(() =>
      discoverBrowserExecutable('/nonexistent/chrome', { exists: () => false }),
    ).toThrow(/does not exist/i)

    expect(() =>
      discoverBrowserExecutable(undefined, { platform: 'linux', env: {}, exists: () => false, which: () => null }),
    ).toThrow(/No local Chrome/i)

    const headlessArgs = buildManagedBrowserArgs({
      profileDir: '/tmp/apsis-home/browser-profile',
      headless: true,
      viewport: { width: 1280, height: 800 },
    })
    expect(headlessArgs).toContain('--remote-debugging-port=0')
    expect(headlessArgs.some(a => a.startsWith('--user-data-dir='))).toBe(true)
    expect(headlessArgs).toContain('--headless=new')
    expect(headlessArgs).toContain('--window-size=1280,800')

    const visibleArgs = buildManagedBrowserArgs({
      profileDir: '/tmp/apsis-home/browser-profile',
      headless: false,
      viewport: { width: 1280, height: 800 },
    })
    expect(visibleArgs).not.toContain('--headless=new')
  })
})
