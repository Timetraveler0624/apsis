/**
 * Core stateful engine for `@apsis-ai/browser` (`ApsisBrowserManager`).
 *
 * Hardened invariants:
 * - Strictly lazy launch: 0 browser processes on boot; starts ONLY on first active tool/UI action.
 * - Runtime URL security: CDP `Fetch` interception blocks redirects/subresources targeting Apsis loopback ports,
 *   cloud metadata endpoints, or local schemes; unsafe existing targets are never attached; active URL re-checked before reads/eval.
 * - Credential protection: atomic deep-active-element focus verification across Shadow DOM for `type` & `press`,
 *   sensitive value/text redaction in `snapshot` & `read`, and `eval` pre-flight refusal when any password field is filled.
 * - Workspace-confined `upload`: `realpathSync` confinement inside active workspace root; refused on `remote_cdp`.
 * - Per-session target & handoff delta isolation: concurrent sessions own distinct tabs & deltas.
 * - Race-safe lifecycle: `launchGeneration` + `AbortController` prevent post-dispose zombie launches;
 *   unexpected disconnects still clean up locally owned child processes and clear stale frames.
 * - Screenshots saved to `$DSH_HOME/browser-profile/screenshots/` (max 20) instead of bloating model text history with Base64.
 */

import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  CdpClient,
  probeRemoteCdp,
  resolveCdpEndpoint,
  type CdpConnectOptions,
  type CdpFetchLike,
  type CdpWebSocketFactory,
} from './cdp-client.js'
import {
  discoverBrowserExecutable,
  launchManagedBrowser,
  resolveBrowserDownloadsDir,
  resolveBrowserProfileDir,
  resolveBrowserScreenshotsDir,
  terminateBrowserProcess,
  type ManagedBrowserProcess,
} from './chrome-discovery.js'
import {
  buildDeepActiveElementExpression,
  buildPageHasNonEmptyPasswordExpression,
  buildPasswordGuardExpression,
  buildSafeEvalExpression,
  hasBlockedPasswordEvalPattern,
  isSensitiveCredentialDescriptor,
  resolveConfinedWorkspaceFile,
  sanitizeCdpErrorMessage,
  validateCustomCdpUrl,
  validateInterceptedRequestUrl,
  validateNavigationUrl,
  type SensitiveFieldDescriptor,
} from './security.js'
import type {
  BrowserFrameEvent,
  BrowserPluginConfig,
  BrowserPublicSnapshot,
  BrowserRunMode,
  BrowserServiceApi,
  BrowserSnapshotElement,
  BrowserStatus,
  BrowserTabSummary,
  BrowserToolAction,
  BrowserToolExecutionContext,
  BrowserToolInput,
  BrowserToolResult,
  BrowserUiActionRequest,
  BrowserUiActionResponse,
  BrowserViewport,
} from './types.js'

export interface ApsisBrowserManagerDeps {
  readonly now?: () => number
  readonly webSocketFactory?: CdpWebSocketFactory
  readonly fetchFn?: CdpFetchLike
  readonly discoverExecutable?: typeof discoverBrowserExecutable
  readonly launchBrowser?: typeof launchManagedBrowser
  readonly terminateProcess?: typeof terminateBrowserProcess
  readonly connectCdp?: (wsUrl: string, opts: CdpConnectOptions) => Promise<CdpClient>
  readonly resolveEndpoint?: typeof resolveCdpEndpoint
  readonly probeCdp?: typeof probeRemoteCdp
}

export interface ApsisBrowserManagerOptions {
  readonly dshHomeDir: string
  readonly getConfig: () => BrowserPluginConfig
  readonly getBlockedLocalPorts?: () => readonly number[]
  readonly onStateChange?: (snapshot: BrowserPublicSnapshot) => void
  readonly deps?: ApsisBrowserManagerDeps
}

type StreamEvent =
  | { readonly type: 'snapshot'; readonly data: BrowserPublicSnapshot }
  | { readonly type: 'frame'; readonly data: BrowserFrameEvent }

interface HandoffBaseline {
  readonly ownerSessionKey: string | null
  readonly targetId: string | null
  readonly url: string
  readonly title: string
  readonly tabUrls: readonly string[]
}

interface PendingHandoffDeltaEntry {
  readonly sessionKey: string
  readonly targetId: string
  readonly summary: string
}

const MAX_RETAINED_SCREENSHOTS = 20

const SPECIAL_KEY_MAP: Readonly<Record<string, { readonly key: string; readonly code: string; readonly keyCode: number }>> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  return: { key: 'Enter', code: 'Enter', keyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
  ' ': { key: ' ', code: 'Space', keyCode: 32 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
}

function clampViewport(cfg: BrowserPluginConfig): BrowserViewport {
  const width = Number.isFinite(cfg.viewportWidth)
    ? Math.max(360, Math.min(3840, Math.floor(cfg.viewportWidth)))
    : 1280
  const height = Number.isFinite(cfg.viewportHeight)
    ? Math.max(320, Math.min(2160, Math.floor(cfg.viewportHeight)))
    : 800
  return { width, height }
}

function clampIdleMs(cfg: BrowserPluginConfig): number {
  const mins = Number.isFinite(cfg.idleTimeoutMinutes)
    ? Math.max(1, Math.min(240, cfg.idleTimeoutMinutes))
    : 15
  return Math.round(mins * 60_000)
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('Browser wait aborted.'))
  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectSleep(new Error('Browser wait aborted.'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function buildSnapshotScript(): string {
  const guardFn = buildPasswordGuardExpression()
  return `(function() {
    var isSensitive = ${guardFn};
    var prev = document.querySelectorAll('[data-apsis-ref]');
    for (var p = 0; p < prev.length; p++) prev[p].removeAttribute('data-apsis-ref');
    var selector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="radio"], [role="combobox"], [role="tab"], [contenteditable="true"]';
    var nodes = Array.prototype.slice.call(document.querySelectorAll(selector));
    var out = [];
    var idx = 0;
    for (var i = 0; i < nodes.length && out.length < 120; i++) {
      var el = nodes[i];
      if (!el || el.nodeType !== 1) continue;
      var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
      var rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (rect && rect.width === 0 && rect.height === 0) continue;
      idx += 1;
      var ref = 'e' + idx;
      el.setAttribute('data-apsis-ref', ref);
      var tag = (el.tagName || '').toLowerCase();
      var type = (el.getAttribute('type') || '').toLowerCase().trim() || undefined;
      var role = (el.getAttribute('role') || '').toLowerCase().trim() || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' || tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : tag);
      // Detect sensitivity FIRST so sensitive control textContent/value is NEVER leaked into name!
      var sensitive = isSensitive(el);
      var labelText = '';
      try {
        if (el.labels && el.labels.length) {
          for (var l = 0; l < el.labels.length; l++) labelText += ' ' + (el.labels[l].textContent || '');
        }
      } catch (_) {}
      var rawName = sensitive
        ? (el.getAttribute('aria-label') || labelText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || 'Password field')
        : (el.getAttribute('aria-label') || labelText || el.getAttribute('placeholder') || el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('name') || '');
      rawName = String(rawName).replace(/\\s+/g, ' ').trim();
      var val;
      if (sensitive) {
        val = '[password: protected]';
      } else if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        val = String(el.value || '').slice(0, 120);
      }
      var href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 200) : undefined;
      var item = {
        ref: ref,
        tag: tag,
        role: role,
        name: rawName.slice(0, 120),
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true')
      };
      if (type) item.type = type;
      if (val !== undefined && val !== '') item.value = val;
      if (href) item.href = href;
      if (sensitive) item.passwordProtected = true;
      out.push(item);
    }
    return {
      url: String(location.href || ''),
      title: String(document.title || ''),
      elements: out
    };
  })()`
}

function buildReadScript(offset: number, maxChars: number): string {
  const guardFn = buildPasswordGuardExpression()
  return `(function() {
    var isSensitive = ${guardFn};
    var root = document.querySelector('main, article, [role="main"]') || document.body || document.documentElement;
    if (!root) return { url: String(location.href || ''), title: String(document.title || ''), content: '', totalChars: 0, nextOffset: null };
    var skipTags = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, SVG: 1, NAV: 1, FOOTER: 1, TEMPLATE: 1 };
    var chunks = [];
    var walk = function(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        var t = String(node.nodeValue || '').replace(/\\s+/g, ' ').trim();
        if (t) chunks.push(t);
        return;
      }
      if (node.nodeType !== 1) return;
      if (skipTags[node.tagName]) return;
      if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return;
      var style = window.getComputedStyle ? window.getComputedStyle(node) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return;
      // Never extract textContent or value from sensitive credential controls!
      if (isSensitive(node)) {
        chunks.push('[password: protected]');
        return;
      }
      var children = node.childNodes;
      for (var i = 0; i < children.length; i++) walk(children[i]);
      if (/^(P|DIV|LI|TR|H1|H2|H3|H4|H5|H6|SECTION|ARTICLE|BLOCKQUOTE|PRE|BR)$/.test(node.tagName)) {
        chunks.push('\\n');
      }
    };
    walk(root);
    var full = chunks.join(' ').replace(/ *\\n */g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
    var total = full.length;
    var start = Math.max(0, Math.min(total, ${String(Math.floor(offset))}));
    var limit = Math.max(200, Math.min(30000, ${String(Math.floor(maxChars))}));
    var slice = full.slice(start, start + limit);
    var nextOffset = start + slice.length < total ? start + slice.length : null;
    return {
      url: String(location.href || ''),
      title: String(document.title || ''),
      content: slice,
      totalChars: total,
      nextOffset: nextOffset
    };
  })()`
}

function buildLocateElementScript(ref?: string, selector?: string): string {
  const refJson = JSON.stringify(ref ?? '')
  const selJson = JSON.stringify(selector ?? '')
  return `(function() {
    var ref = ${refJson};
    var sel = ${selJson};
    var el = ref ? document.querySelector('[data-apsis-ref="' + ref.replace(/"/g, '\\\\"') + '"]') : (sel ? document.querySelector(sel) : null);
    if (!el) return { found: false };
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
    var rect = el.getBoundingClientRect();
    return {
      found: true,
      x: Math.round(rect.left + rect.width / 2),
      y: Math.round(rect.top + rect.height / 2)
    };
  })()`
}

/**
 * Atomic locate -> sensitivity check -> focus -> Shadow-DOM deep-active-element verification -> optional clear.
 * Guarantees `Input.insertText` is NEVER dispatched if focus failed, shifted to another element, or landed on a password field!
 */
function buildAtomicFocusAndVerifyScript(
  ref: string | undefined,
  selector: string | undefined,
  clear: boolean,
): string {
  const refJson = JSON.stringify(ref ?? '')
  const selJson = JSON.stringify(selector ?? '')
  const guardFn = buildPasswordGuardExpression()
  const deepActiveFn = buildDeepActiveElementExpression()
  return `(function() {
    var isSensitive = ${guardFn};
    var getDeepActive = ${deepActiveFn};
    var describeEl = function(node) {
      if (!node || node.nodeType !== 1) return {};
      var labelText = '';
      try {
        if (node.labels && node.labels.length) {
          for (var i = 0; i < node.labels.length; i++) labelText += ' ' + (node.labels[i].textContent || '');
        }
      } catch (_) {}
      return {
        tag: (node.tagName || '').toLowerCase(),
        type: (node.getAttribute && (node.getAttribute('type') || '') || '').toLowerCase(),
        autocomplete: (node.getAttribute && node.getAttribute('autocomplete')) || '',
        name: (node.getAttribute && node.getAttribute('name')) || '',
        id: node.id || '',
        placeholder: (node.getAttribute && node.getAttribute('placeholder')) || '',
        ariaLabel: (node.getAttribute && node.getAttribute('aria-label')) || '',
        labelText: labelText.trim(),
        role: ((node.getAttribute && node.getAttribute('role')) || '').toLowerCase()
      };
    };

    var ref = ${refJson};
    var sel = ${selJson};
    var el = ref ? document.querySelector('[data-apsis-ref="' + ref.replace(/"/g, '\\\\"') + '"]') : (sel ? document.querySelector(sel) : null);
    if (!el) return { status: 'not_found' };

    var targetDesc = describeEl(el);
    if (isSensitive(el)) {
      return { status: 'sensitive_target', descriptor: targetDesc };
    }

    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
    if (el.focus) el.focus();

    var deepActive = getDeepActive(document);
    if (!deepActive) {
      return { status: 'focus_failed', descriptor: targetDesc };
    }
    var activeDesc = describeEl(deepActive);
    if (isSensitive(deepActive)) {
      return { status: 'sensitive_active', descriptor: activeDesc };
    }
    var exactMatch = deepActive === el || (Boolean(el.isContentEditable) && el.contains && el.contains(deepActive));
    if (!exactMatch) {
      return { status: 'focus_mismatch', descriptor: activeDesc };
    }

    if (${clear ? 'true' : 'false'}) {
      if ('value' in el) {
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (el.isContentEditable) {
        el.textContent = '';
      }
    }
    return { status: 'ok', descriptor: targetDesc };
  })()`
}

function buildDeepActiveSensitiveCheckScript(): string {
  const guardFn = buildPasswordGuardExpression()
  const deepActiveFn = buildDeepActiveElementExpression()
  return `(function() {
    var isSensitive = ${guardFn};
    var getDeepActive = ${deepActiveFn};
    var active = getDeepActive(document);
    if (!active) return { sensitive: false };
    return {
      sensitive: Boolean(isSensitive(active)),
      descriptor: {
        tag: (active.tagName || '').toLowerCase(),
        type: (active.getAttribute && (active.getAttribute('type') || '') || '').toLowerCase(),
        autocomplete: (active.getAttribute && active.getAttribute('autocomplete')) || '',
        name: (active.getAttribute && active.getAttribute('name')) || '',
        id: active.id || '',
        placeholder: (active.getAttribute && active.getAttribute('placeholder')) || '',
        ariaLabel: (active.getAttribute && active.getAttribute('aria-label')) || '',
        role: ((active.getAttribute && active.getAttribute('role')) || '').toLowerCase()
      }
    };
  })()`
}

function parseKeySpec(rawKey: string): {
  readonly key: string
  readonly code: string
  readonly keyCode: number
  readonly modifiers: number
  readonly text?: string
} {
  const parts = rawKey
    .split('+')
    .map(p => p.trim())
    .filter(Boolean)
  let modifiers = 0
  let mainKey = rawKey.trim()
  if (parts.length > 1) {
    mainKey = parts[parts.length - 1]!
    for (let i = 0; i < parts.length - 1; i += 1) {
      const m = parts[i]!.toLowerCase()
      if (m === 'alt' || m === 'option') modifiers |= 1
      else if (m === 'ctrl' || m === 'control') modifiers |= 2
      else if (m === 'meta' || m === 'cmd' || m === 'command') modifiers |= 4
      else if (m === 'shift') modifiers |= 8
    }
  }
  const special = SPECIAL_KEY_MAP[mainKey.toLowerCase()]
  if (special) {
    return {
      ...special,
      modifiers,
      ...(special.key === 'Enter' ? { text: '\r' } : special.key === ' ' ? { text: ' ' } : {}),
    }
  }
  const ch = mainKey.length === 1 ? mainKey : mainKey[0] ?? ''
  const upper = ch.toUpperCase()
  const code = /^[A-Z]$/.test(upper)
    ? `Key${upper}`
    : /^[0-9]$/.test(ch)
      ? `Digit${ch}`
      : ch
  return {
    key: ch,
    code,
    keyCode: upper.charCodeAt(0) || 0,
    modifiers,
    ...(modifiers === 0 && ch.length === 1 ? { text: ch } : {}),
  }
}

export class ApsisBrowserManager implements BrowserServiceApi {
  private readonly profileDir: string
  private readonly downloadsDir: string
  private readonly screenshotsDir: string
  private readonly getConfig: () => BrowserPluginConfig
  private readonly getBlockedLocalPorts: () => readonly number[]
  private readonly onStateChange: ((snapshot: BrowserPublicSnapshot) => void) | undefined
  private readonly now: () => number
  private readonly deps: Required<Omit<ApsisBrowserManagerDeps, 'webSocketFactory' | 'fetchFn'>> & {
    readonly webSocketFactory?: CdpWebSocketFactory
    readonly fetchFn?: CdpFetchLike
  }

  private status: BrowserStatus = 'idle'
  private mode: BrowserRunMode = 'headless'
  private managedProcess: ManagedBrowserProcess | null = null
  private cdp: CdpClient | null = null
  private activeTargetId: string | null = null
  private activeSessionId: string | null = null
  private tabs: BrowserTabSummary[] = []
  private currentUrl = ''
  private currentTitle = ''
  private executableLabel: string | null = null
  private pausedForHuman = false
  private pauseReason: string | null = null
  private handoffBaseline: HandoffBaseline | null = null
  private readonly sessionTargets = new Map<string, string>()
  private readonly pendingHandoffDeltaByOwner = new Map<string, PendingHandoffDeltaEntry>()
  private lastError: string | null = null
  private lastActivityAt: number | null = null
  private idleExpiresAt: number | null = null
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private latestFrame: { readonly data: Buffer; readonly seq: number; readonly mime: 'image/jpeg' } | null = null
  private frameSeqCounter = 0
  private screencastSessionId: string | null = null
  private cdpFrameUnsub: (() => void) | null = null
  private cdpEventUnsub: (() => void) | null = null
  private launchGeneration = 0
  private enableGeneration = 0
  private lastEnabledForGen: boolean
  private launchAbortController: AbortController | null = null
  private readonly disposeAbortController = new AbortController()
  private disposed = false

  private readonly streamListeners = new Set<(event: StreamEvent) => void>()
  private readonly enabledListeners = new Set<(enabled: boolean) => void>()
  private lastKnownEnabled: boolean
  private queueTail: Promise<void> = Promise.resolve()
  private cleanupGate: Promise<void> = Promise.resolve()

  constructor(options: ApsisBrowserManagerOptions) {
    this.profileDir = resolveBrowserProfileDir(options.dshHomeDir)
    this.downloadsDir = resolveBrowserDownloadsDir(options.dshHomeDir)
    this.screenshotsDir = resolveBrowserScreenshotsDir(options.dshHomeDir)
    this.getConfig = options.getConfig
    this.getBlockedLocalPorts = options.getBlockedLocalPorts ?? (() => [])
    this.onStateChange = options.onStateChange
    this.now = options.deps?.now ?? (() => Date.now())
    const initialEnabled = Boolean(this.getConfig().enabled)
    this.lastKnownEnabled = initialEnabled
    this.lastEnabledForGen = initialEnabled
    this.deps = {
      now: this.now,
      discoverExecutable: options.deps?.discoverExecutable ?? discoverBrowserExecutable,
      launchBrowser: options.deps?.launchBrowser ?? launchManagedBrowser,
      terminateProcess: options.deps?.terminateProcess ?? terminateBrowserProcess,
      connectCdp: options.deps?.connectCdp ?? ((wsUrl, opts) => CdpClient.connect(wsUrl, opts)),
      resolveEndpoint: options.deps?.resolveEndpoint ?? resolveCdpEndpoint,
      probeCdp: options.deps?.probeCdp ?? probeRemoteCdp,
      ...(options.deps?.webSocketFactory ? { webSocketFactory: options.deps.webSocketFactory } : {}),
      ...(options.deps?.fetchFn ? { fetchFn: options.deps.fetchFn } : {}),
    }
  }

  get browserProfileDir(): string {
    return this.profileDir
  }

  get browserScreenshotsDir(): string {
    return this.screenshotsDir
  }

  private syncEnableGeneration(): number {
    const enabled = Boolean(this.getConfig().enabled)
    if (enabled !== this.lastEnabledForGen) {
      this.lastEnabledForGen = enabled
      this.enableGeneration += 1
    }
    return this.enableGeneration
  }

  private assertEnabledGeneration(expectedGen: number): string | null {
    if (this.disposed) return 'Browser service is disposed.'
    const currentGen = this.syncEnableGeneration()
    if (!this.getConfig().enabled) {
      return 'Browser plugin is disabled in settings.'
    }
    if (currentGen !== expectedGen) {
      return 'Browser plugin was disabled while action was queued; stale action discarded.'
    }
    return null
  }

  private formatSafeError(err: unknown, extraSensitiveUrls?: readonly (string | null | undefined)[]): string {
    const customCdpUrl = this.getConfig().customCdpUrl?.trim()
    const sensitive: Array<string | null | undefined> = [...(extraSensitiveUrls ?? [])]
    if (customCdpUrl) sensitive.push(customCdpUrl)
    const rawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown error')
    const shouldScrub =
      (err instanceof Error && err.name === 'CdpError') ||
      (extraSensitiveUrls !== undefined && extraSensitiveUrls.length > 0) ||
      Boolean(customCdpUrl && rawMsg.includes(customCdpUrl)) ||
      /\b(?:wss?:\/\/|(?:https?):\/\/[^/\s]*@|(?:https?):\/\/[^\s"'<>)]*[?#])/i.test(rawMsg)
    if (shouldScrub) {
      return sanitizeCdpErrorMessage(err, sensitive)
    }
    return rawMsg
  }

  private runCleanupSerialized(task: () => Promise<void>): Promise<void> {
    const next = this.cleanupGate.then(task, task)
    this.cleanupGate = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * React to volatile config updates: if `enabled` flipped to `false`, immediately shut down
   * any running browser/screencast and clear cached frames.
   */
  notifyConfigChanged(): void {
    if (this.disposed) return
    const cfg = this.getConfig()
    const enabled = Boolean(cfg.enabled)
    this.syncEnableGeneration()
    this.notifyEnabledListeners(enabled)
    if (!enabled) {
      this.launchGeneration += 1
      this.launchAbortController?.abort()
      void this.closeBrowser('disabled')
      return
    }
    this.emitSnapshot()
  }

  private notifyEnabledListeners(enabled: boolean): void {
    if (this.lastKnownEnabled === enabled) return
    this.lastKnownEnabled = enabled
    for (const listener of [...this.enabledListeners]) {
      try {
        listener(enabled)
      } catch {
        // Ignore broken enabled listener
      }
    }
  }

  getSnapshot(): BrowserPublicSnapshot {
    const cfg = this.getConfig()
    const viewport = clampViewport(cfg)
    const customCdpConfigured = Boolean(cfg.customCdpUrl?.trim())
    const effectiveMode: BrowserRunMode =
      this.status === 'idle'
        ? customCdpConfigured
          ? 'remote_cdp'
          : cfg.defaultHeadless
            ? 'headless'
            : 'visible'
        : this.mode

    return {
      status: this.status,
      mode: effectiveMode,
      enabled: Boolean(cfg.enabled),
      activeTabId: this.activeTargetId,
      url: this.currentUrl,
      title: this.currentTitle,
      viewport,
      tabs: [...this.tabs],
      pausedForHuman: this.pausedForHuman,
      pauseReason: this.pauseReason,
      idleTimeoutMs: clampIdleMs(cfg),
      idleExpiresAt: this.idleExpiresAt,
      customCdpConfigured,
      executableLabel: this.executableLabel,
      lastFrameSeq: this.latestFrame?.seq ?? 0,
      lastActivityAt: this.lastActivityAt,
      error: this.lastError,
    }
  }

  getLatestFrame(): { readonly data: Buffer; readonly seq: number; readonly mime: 'image/jpeg' } | null {
    return this.latestFrame
  }

  subscribeStream(listener: (event: StreamEvent) => void): () => void {
    if (this.disposed) {
      return () => {}
    }
    const wasEmpty = this.streamListeners.size === 0
    this.streamListeners.add(listener)
    try {
      listener({ type: 'snapshot', data: this.getSnapshot() })
    } catch {
      // Ignore listener failure on initial push
    }
    if (wasEmpty && this.cdp && this.activeSessionId) {
      void this.ensureScreencastRunning()
    }
    return () => {
      this.streamListeners.delete(listener)
      if (this.streamListeners.size === 0) {
        void this.stopScreencastIfRunning()
      }
    }
  }

  subscribeEnabled(listener: (enabled: boolean) => void): () => void {
    if (this.disposed) {
      return () => {}
    }
    if (this.enabledListeners.size === 0) {
      this.lastKnownEnabled = Boolean(this.getConfig().enabled)
    }
    this.enabledListeners.add(listener)
    return () => {
      this.enabledListeners.delete(listener)
    }
  }

  async testRemoteCdp(cdpUrl?: string): Promise<{
    readonly ok: boolean
    readonly browser?: string
    readonly protocolVersion?: string
    readonly targetsCount?: number
    readonly error?: string
  }> {
    if (this.disposed) {
      return { ok: false, error: 'Browser service is disposed.' }
    }
    if (!this.getConfig().enabled) {
      return { ok: false, error: 'Browser plugin is disabled in settings.' }
    }
    const targetUrl = (cdpUrl ?? this.getConfig().customCdpUrl ?? '').trim()
    const probed = await this.deps.probeCdp(targetUrl, {
      blockedLocalPorts: this.getBlockedLocalPorts(),
      ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {}),
      ...(this.deps.webSocketFactory ? { webSocketFactory: this.deps.webSocketFactory } : {}),
    })
    if (!probed.ok && probed.error) {
      return {
        ...probed,
        error: sanitizeCdpErrorMessage(probed.error, [targetUrl]),
      }
    }
    return probed
  }

  async closeBrowser(reason = 'manual_close'): Promise<void> {
    await this.enqueue(async () => {
      await this.teardownBrowserInternal(reason)
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.launchGeneration += 1
    this.enableGeneration += 1
    this.disposeAbortController.abort()
    this.launchAbortController?.abort()
    this.launchAbortController = null
    this.clearIdleTimer()
    this.streamListeners.clear()
    this.enabledListeners.clear()
    await this.enqueue(async () => {
      await this.teardownBrowserInternal('plugin_disposed')
    })
    await this.cleanupGate
  }

  async executeToolAction(
    input: BrowserToolInput,
    signal?: AbortSignal,
    execContext?: BrowserToolExecutionContext,
  ): Promise<BrowserToolResult> {
    const action = input.action
    if (this.disposed) {
      return this.buildToolError(action, 'Browser service is disposed.')
    }
    const queuedEnableGen = this.syncEnableGeneration()
    const cfg = this.getConfig()
    if (!cfg.enabled) {
      return this.buildToolError(action, 'Browser plugin is disabled in settings.')
    }

    const sessionKey = execContext?.sessionId?.trim() || '__default__'

    return this.enqueue(async () => {
      const enabledErr = this.assertEnabledGeneration(queuedEnableGen)
      if (enabledErr) {
        return this.buildToolError(action, enabledErr)
      }
      signal?.throwIfAborted()
      const effectiveSignal = signal
        ? AbortSignal.any([signal, this.disposeAbortController.signal])
        : this.disposeAbortController.signal

      // Respect human takeover pause strictly (INCLUDING `close` and other sessions' `handoff`!)
      // Check pause BEFORE switching/selecting any session target so the user's active tab is never hijacked.
      if (this.pausedForHuman) {
        const snap = this.getSnapshot()
        const ownerKey = this.handoffBaseline?.ownerSessionKey ?? null
        const sameOwner = ownerKey === sessionKey
        const existingOwnerOfActive = this.findSessionKeyByTargetId(this.activeTargetId)
        const activeOwnedByOther = Boolean(
          existingOwnerOfActive && existingOwnerOfActive !== sessionKey,
        )
        const sessionMeta =
          sameOwner && !activeOwnedByOther
            ? { url: snap.url, title: snap.title }
            : this.getBoundTargetMeta(sessionKey)

        if (action === 'handoff') {
          if (sameOwner) {
            return {
              ok: true,
              action: 'handoff',
              url: sessionMeta.url,
              title: sessionMeta.title,
              tabCount: snap.tabs.length,
              mode: snap.mode,
              pausedForHuman: true,
              summary: `Browser is already paused for human takeover for this session (${snap.pauseReason ?? 'human_takeover'}). Wait for the user to click "Hand back to AI".`,
            }
          }
          return {
            ...this.buildToolError(
              'handoff',
              `Browser is busy in human takeover (${snap.pauseReason ?? 'human_takeover'}) for another session. Wait for the user to hand back control before requesting handoff.`,
              sessionMeta,
            ),
            pausedForHuman: true,
          }
        }
        if (action === 'close') {
          return {
            ...this.buildToolError(
              'close',
              `Refused to close browser while paused for human control (${snap.pauseReason ?? 'human_takeover'}). Wait for the user to click "Hand back to AI" or close the window themselves.`,
              sessionMeta,
            ),
            pausedForHuman: true,
          }
        }
        return {
          ok: true,
          action,
          url: sessionMeta.url,
          title: sessionMeta.title,
          tabCount: snap.tabs.length,
          mode: snap.mode,
          pausedForHuman: true,
          summary: `Browser is paused for human interaction (${snap.pauseReason ?? 'human_takeover'}). Ask the user to finish and click "Hand back to AI" before retrying.`,
        }
      }

      // Non-launching actions when idle
      if (action === 'close') {
        await this.teardownBrowserInternal('tool_close')
        return this.buildToolOk('close', 'Browser closed and resources released.')
      }
      if (this.status === 'idle' && (action === 'console' || action === 'network' || action === 'downloads')) {
        return {
          ...this.buildToolOk(action, `Browser is idle; no ${action} entries recorded.`, { url: '', title: '' }),
          ...(action === 'console' ? { console: [] } : {}),
          ...(action === 'network' ? { network: [] } : {}),
          ...(action === 'downloads' ? { downloads: [] } : {}),
        }
      }

      // Agent-initiated handoff (e.g., login / 2FA / CAPTCHA)
      if (action === 'handoff') {
        try {
          if (!this.cdp || this.cdp.isClosed || !this.activeSessionId || this.status === 'idle' || this.status === 'error') {
            await this.ensureStarted({
              headless: Boolean(this.getConfig().defaultHeadless),
              signal: effectiveSignal,
            })
          }
          const postStartErr = this.assertEnabledGeneration(queuedEnableGen)
          if (postStartErr) {
            return this.buildToolError('handoff', postStartErr)
          }
          await this.ensureSessionTarget(sessionKey, effectiveSignal)
          if (!this.cdp || this.cdp.isClosed || !this.activeTargetId || !this.activeSessionId) {
            return this.buildToolError(
              'handoff',
              'Cannot enter human handoff because browser connection or active page is unavailable.',
            )
          }
          await this.enterHandoffInternal(input.reason?.trim() || 'agent_requested', sessionKey)
          const snap = this.getSnapshot()
          return {
            ok: true,
            action: 'handoff',
            url: snap.url,
            title: snap.title,
            tabCount: snap.tabs.length,
            mode: snap.mode,
            pausedForHuman: true,
            summary: `Paused browser for human takeover (${snap.pauseReason ?? 'agent_requested'}). Wait for the user to complete login/verification and click "Hand back to AI".`,
          }
        } catch (err) {
          return this.buildToolError('handoff', this.formatSafeError(err))
        }
      }

      // Pre-validate navigation URL BEFORE launching any browser process!
      if (action === 'open') {
        const check = validateNavigationUrl(input.url ?? '', {
          blockedLocalPorts: this.getBlockedLocalPorts(),
        })
        if (!check.ok) {
          return this.buildToolError('open', check.reason)
        }
      }
      if (action === 'tabs' && input.tabOp === 'new' && input.url) {
        const check = validateNavigationUrl(input.url, {
          blockedLocalPorts: this.getBlockedLocalPorts(),
        })
        if (!check.ok) {
          return this.buildToolError('tabs', check.reason)
        }
      }
      if (action === 'eval') {
        const script = input.script?.trim() ?? ''
        if (!script) {
          return this.buildToolError('eval', 'eval action requires a non-empty "script" string.')
        }
        if (hasBlockedPasswordEvalPattern(script)) {
          return this.buildToolError(
            'eval',
            'Refused to execute script that directly reads password input values. Password fields are protected.',
          )
        }
      }

      try {
        await this.ensureStarted({ signal: effectiveSignal })
        const postStartErr = this.assertEnabledGeneration(queuedEnableGen)
        if (postStartErr) {
          return this.buildToolError(action, postStartErr)
        }
        const isDiagnosticAction = action === 'console' || action === 'network' || action === 'downloads'
        let targetForHandoff: string | null
        if (!isDiagnosticAction) {
          await this.ensureSessionTarget(sessionKey, effectiveSignal, action === 'open')
          targetForHandoff = this.activeTargetId
        } else {
          targetForHandoff = this.getLiveBoundTargetId(sessionKey)
        }
        this.touchActivity()
        const result = await this.dispatchToolActionConnected(
          input,
          sessionKey,
          effectiveSignal,
          execContext,
          targetForHandoff,
        )
        const handoffDelta =
          targetForHandoff !== null
            ? this.consumePendingHandoffDelta(sessionKey, targetForHandoff)
            : null
        return handoffDelta ? { ...result, handoffDelta } : result
      } catch (err) {
        return this.buildToolError(action, this.formatSafeError(err))
      }
    })
  }

  async executeUiAction(req: BrowserUiActionRequest): Promise<BrowserUiActionResponse> {
    if (this.disposed) {
      return { ok: false, snapshot: this.getSnapshot(), error: 'Browser service is disposed.' }
    }
    if (req.action === 'testRemoteCdp') {
      const probed = await this.testRemoteCdp(req.cdpUrl)
      return {
        ok: probed.ok,
        snapshot: this.getSnapshot(),
        ...(probed.ok
          ? {
              summary: `Connected to ${probed.browser ?? 'remote CDP'}${probed.targetsCount !== undefined ? ` (${String(probed.targetsCount)} tabs)` : ''}.`,
              detail: {
                ...(probed.browser ? { browser: probed.browser } : {}),
                ...(probed.protocolVersion ? { protocolVersion: probed.protocolVersion } : {}),
                ...(probed.targetsCount !== undefined ? { targetsCount: probed.targetsCount } : {}),
              },
            }
          : { error: probed.error ?? 'Failed to reach remote CDP endpoint.' }),
      }
    }

    const queuedEnableGen = this.syncEnableGeneration()
    const cfg = this.getConfig()
    if (!cfg.enabled && req.action !== 'close') {
      return { ok: false, snapshot: this.getSnapshot(), error: 'Browser plugin is disabled in settings.' }
    }

    return this.enqueue(async (): Promise<BrowserUiActionResponse> => {
      if (this.disposed) {
        return { ok: false, snapshot: this.getSnapshot(), error: 'Browser service is disposed.' }
      }
      if (req.action !== 'close') {
        const enabledErr = this.assertEnabledGeneration(queuedEnableGen)
        if (enabledErr) {
          return { ok: false, snapshot: this.getSnapshot(), error: enabledErr }
        }
      }
      const ensureStillEnabled = (): BrowserUiActionResponse | null => {
        if (req.action === 'close') return null
        const errMsg = this.assertEnabledGeneration(queuedEnableGen)
        return errMsg ? { ok: false, snapshot: this.getSnapshot(), error: errMsg } : null
      }
      try {
        switch (req.action) {
          case 'close': {
            await this.teardownBrowserInternal('ui_close')
            return { ok: true, snapshot: this.getSnapshot(), summary: 'Browser closed.' }
          }

          case 'handoff': {
            if (!this.cdp || this.cdp.isClosed || !this.activeSessionId || this.status === 'idle' || this.status === 'error') {
              await this.ensureStarted({})
            }
            const stale = ensureStillEnabled()
            if (stale) return stale
            await this.enterHandoffInternal(req.reason?.trim() || 'user_requested')
            this.touchActivity()
            return { ok: true, snapshot: this.getSnapshot(), summary: 'AI paused for human control.' }
          }

          case 'handback': {
            const delta = await this.exitHandoffInternal()
            this.touchActivity()
            return { ok: true, snapshot: this.getSnapshot(), summary: delta }
          }

          case 'popOutVisible': {
            const summary = await this.popOutVisibleInternal()
            const stale = ensureStillEnabled()
            if (stale) return stale
            this.touchActivity()
            return { ok: true, snapshot: this.getSnapshot(), summary }
          }

          case 'navigate': {
            const check = validateNavigationUrl(req.url, {
              blockedLocalPorts: this.getBlockedLocalPorts(),
            })
            if (!check.ok) {
              return { ok: false, snapshot: this.getSnapshot(), error: check.reason }
            }
            await this.ensureStarted({})
            const stale = ensureStillEnabled()
            if (stale) return stale
            this.touchActivity()
            await this.navigateActiveTab(check.normalizedUrl)
            await this.captureAndBroadcastSingleFrame()
            return {
              ok: true,
              snapshot: this.getSnapshot(),
              summary: `Navigated to ${this.currentUrl || check.normalizedUrl}.`,
            }
          }

          case 'goBack':
          case 'goForward': {
            await this.ensureStarted({})
            const stale = ensureStillEnabled()
            if (stale) return stale
            this.touchActivity()
            const sid = this.requireActiveSession()
            const client = this.cdp!
            const hist = (await client.send(
              'Page.getNavigationHistory',
              {},
              { sessionId: sid },
            )) as {
              readonly currentIndex?: number
              readonly entries?: ReadonlyArray<{ readonly id: number; readonly url?: string }>
            }
            const entries = Array.isArray(hist?.entries) ? hist.entries : []
            const curIdx = typeof hist?.currentIndex === 'number' ? hist.currentIndex : -1
            const currentEntry = curIdx >= 0 && curIdx < entries.length ? entries[curIdx] : undefined
            const nextIdx = req.action === 'goBack' ? curIdx - 1 : curIdx + 1
            const targetEntry = nextIdx >= 0 && nextIdx < entries.length ? entries[nextIdx] : undefined
            if (!targetEntry) {
              return {
                ok: true,
                snapshot: this.getSnapshot(),
                detail: { moved: false },
                summary:
                  req.action === 'goBack'
                    ? 'Already at the beginning of navigation history.'
                    : 'Already at the end of navigation history.',
              }
            }
            const committed = await this.runAndWaitForNavigation(
              client,
              sid,
              async () => {
                await client.send(
                  'Page.navigateToHistoryEntry',
                  { entryId: targetEntry.id },
                  { sessionId: sid },
                )
              },
              undefined,
              { expectedEntryId: targetEntry.id, expectedIndex: nextIdx },
            )
            await this.refreshTabsList().catch(() => undefined)
            await this.refreshActivePageMeta().catch(() => undefined)
            if (!committed) {
              const postHist = (await client
                .send('Page.getNavigationHistory', {}, { sessionId: sid })
                .catch(() => null)) as
                | {
                    readonly currentIndex?: number
                    readonly entries?: ReadonlyArray<{ readonly id: number; readonly url?: string }>
                  }
                | null
              const hasValidPostHist =
                postHist !== null &&
                typeof postHist.currentIndex === 'number' &&
                Array.isArray(postHist.entries)
              const postIdx = hasValidPostHist ? postHist.currentIndex! : -1
              const postEntry =
                hasValidPostHist && postIdx >= 0 ? postHist.entries![postIdx] : undefined
              const hasDifferentTargetUrl =
                Boolean(targetEntry.url) && targetEntry.url !== currentEntry?.url
              // Strictly verify authoritative entry ID when available (reject conflicting IDs at `nextIdx`),
              // and never let an equal URL on adjacent history entries fake movement if `postHist` fails.
              const actuallyMoved = hasValidPostHist
                ? postEntry && typeof postEntry.id === 'number'
                  ? postEntry.id === targetEntry.id
                  : postIdx === nextIdx
                : hasDifferentTargetUrl && this.currentUrl === targetEntry.url
              if (!actuallyMoved) {
                this.emitSnapshot()
                return {
                  ok: false,
                  snapshot: this.getSnapshot(),
                  detail: { moved: false, timedOut: true },
                  error:
                    req.action === 'goBack'
                      ? 'Back navigation timed out before committing.'
                      : 'Forward navigation timed out before committing.',
                }
              }
            }
            if (typeof targetEntry.url === 'string' && targetEntry.url && !this.currentUrl) {
              this.currentUrl = targetEntry.url
            }
            this.emitSnapshot()
            await this.captureAndBroadcastSingleFrame()
            return {
              ok: true,
              snapshot: this.getSnapshot(),
              detail: { moved: true, url: this.currentUrl },
              summary: req.action === 'goBack' ? 'Navigated back.' : 'Navigated forward.',
            }
          }

          case 'reload': {
            await this.ensureStarted({})
            const stale = ensureStillEnabled()
            if (stale) return stale
            this.touchActivity()
            const sid = this.requireActiveSession()
            const client = this.cdp!
            const committed = await this.runAndWaitForNavigation(client, sid, async () => {
              await client.send('Page.reload', {}, { sessionId: sid })
            })
            await this.refreshTabsList().catch(() => undefined)
            await this.refreshActivePageMeta().catch(() => undefined)
            this.emitSnapshot()
            await this.captureAndBroadcastSingleFrame()
            if (!committed) {
              return {
                ok: false,
                snapshot: this.getSnapshot(),
                detail: { timedOut: true },
                error: 'Page reload timed out before committing.',
              }
            }
            return { ok: true, snapshot: this.getSnapshot(), summary: 'Reloaded active page.' }
          }

          case 'selectTab': {
            await this.ensureStarted({})
            const stale = ensureStillEnabled()
            if (stale) return stale
            this.touchActivity()
            await this.selectTabInternal(req.tabId)
            await this.captureAndBroadcastSingleFrame()
            return { ok: true, snapshot: this.getSnapshot(), summary: `Selected tab ${req.tabId}.` }
          }

          case 'newTab': {
            let targetUrl = 'about:blank'
            if (req.url?.trim()) {
              const check = validateNavigationUrl(req.url, {
                blockedLocalPorts: this.getBlockedLocalPorts(),
              })
              if (!check.ok) {
                return { ok: false, snapshot: this.getSnapshot(), error: check.reason }
              }
              targetUrl = check.normalizedUrl
            }
            await this.ensureStarted({})
            const stale = ensureStillEnabled()
            if (stale) return stale
            this.touchActivity()
            await this.createAndActivateTab(targetUrl)
            await this.captureAndBroadcastSingleFrame()
            return { ok: true, snapshot: this.getSnapshot(), summary: `Opened new tab (${targetUrl}).` }
          }

          case 'closeTab': {
            if (!this.cdp) {
              return { ok: true, snapshot: this.getSnapshot(), summary: 'Browser is idle.' }
            }
            const stale = ensureStillEnabled()
            if (stale) return stale
            this.touchActivity()
            await this.closeTabInternal(req.tabId)
            return { ok: true, snapshot: this.getSnapshot(), summary: `Closed tab ${req.tabId}.` }
          }

          case 'clickAt': {
            await this.ensureStarted({})
            const staleAfterStart = ensureStillEnabled()
            if (staleAfterStart) return staleAfterStart
            await this.enterHandoffInternal('human_input')
            const staleAfterHandoff = ensureStillEnabled()
            if (staleAfterHandoff) return staleAfterHandoff
            this.touchActivity()
            const sid = this.requireActiveSession()
            const button = req.button ?? 'left'
            const clickCount =
              typeof req.clickCount === 'number' && Number.isInteger(req.clickCount)
                ? Math.min(3, Math.max(1, req.clickCount))
                : 1
            await this.cdp!.send(
              'Input.dispatchMouseEvent',
              { type: 'mouseMoved', x: req.x, y: req.y, button: 'none' },
              { sessionId: sid },
            )
            await this.cdp!.send(
              'Input.dispatchMouseEvent',
              { type: 'mousePressed', x: req.x, y: req.y, button, clickCount },
              { sessionId: sid },
            )
            await this.cdp!.send(
              'Input.dispatchMouseEvent',
              { type: 'mouseReleased', x: req.x, y: req.y, button, clickCount },
              { sessionId: sid },
            )
            await this.refreshActivePageMeta()
            await this.captureAndBroadcastSingleFrame()
            return { ok: true, snapshot: this.getSnapshot(), summary: `Clicked at (${String(req.x)}, ${String(req.y)}).` }
          }

          case 'drag': {
            await this.ensureStarted({})
            const staleAfterStart = ensureStillEnabled()
            if (staleAfterStart) return staleAfterStart
            await this.enterHandoffInternal('human_input')
            const staleAfterHandoff = ensureStillEnabled()
            if (staleAfterHandoff) return staleAfterHandoff
            this.touchActivity()
            const sid = this.requireActiveSession()
            const client = this.cdp!
            let pressed = false
            let lastX = req.fromX
            let lastY = req.fromY
            try {
              await client.send(
                'Input.dispatchMouseEvent',
                { type: 'mouseMoved', x: req.fromX, y: req.fromY, button: 'none' },
                { sessionId: sid },
              )
              // Arm cleanup BEFORE transmitting `mousePressed` so even a response timeout after
              // wire send triggers a best-effort `mouseReleased` on the original CDP session.
              pressed = true
              await client.send(
                'Input.dispatchMouseEvent',
                { type: 'mousePressed', x: req.fromX, y: req.fromY, button: 'left', clickCount: 1 },
                { sessionId: sid },
              )
              const steps = 4
              for (let step = 1; step <= steps; step += 1) {
                const ratio = step / steps
                const mx = Math.round(req.fromX + (req.toX - req.fromX) * ratio)
                const my = Math.round(req.fromY + (req.toY - req.fromY) * ratio)
                await client.send(
                  'Input.dispatchMouseEvent',
                  { type: 'mouseMoved', x: mx, y: my, button: 'left', buttons: 1 },
                  { sessionId: sid },
                )
                lastX = mx
                lastY = my
              }
              await client.send(
                'Input.dispatchMouseEvent',
                { type: 'mouseReleased', x: req.toX, y: req.toY, button: 'left', clickCount: 1 },
                { sessionId: sid },
              )
              pressed = false
            } finally {
              if (pressed) {
                await client
                  .send(
                    'Input.dispatchMouseEvent',
                    { type: 'mouseReleased', x: lastX, y: lastY, button: 'left', clickCount: 1 },
                    { sessionId: sid },
                  )
                  .catch(() => undefined)
              }
            }
            await this.refreshActivePageMeta()
            await this.captureAndBroadcastSingleFrame()
            return { ok: true, snapshot: this.getSnapshot(), summary: 'Dragged on viewport.' }
          }

          case 'scroll': {
            await this.ensureStarted({})
            const staleAfterStart = ensureStillEnabled()
            if (staleAfterStart) return staleAfterStart
            await this.enterHandoffInternal('human_input')
            const staleAfterHandoff = ensureStillEnabled()
            if (staleAfterHandoff) return staleAfterHandoff
            this.touchActivity()
            const sid = this.requireActiveSession()
            await this.cdp!.send(
              'Input.dispatchMouseEvent',
              {
                type: 'mouseWheel',
                x: req.x,
                y: req.y,
                deltaX: req.deltaX,
                deltaY: req.deltaY,
              },
              { sessionId: sid },
            )
            await this.captureAndBroadcastSingleFrame()
            return { ok: true, snapshot: this.getSnapshot(), summary: 'Scrolled viewport.' }
          }

          case 'typeText': {
            await this.ensureStarted({})
            const staleAfterStart = ensureStillEnabled()
            if (staleAfterStart) return staleAfterStart
            await this.enterHandoffInternal('human_input')
            const staleAfterHandoff = ensureStillEnabled()
            if (staleAfterHandoff) return staleAfterHandoff
            this.touchActivity()
            const sid = this.requireActiveSession()
            await this.cdp!.send('Input.insertText', { text: req.text }, { sessionId: sid })
            await this.captureAndBroadcastSingleFrame()
            return { ok: true, snapshot: this.getSnapshot(), summary: 'Sent text input.' }
          }

          case 'keyPress': {
            await this.ensureStarted({})
            const staleAfterStart = ensureStillEnabled()
            if (staleAfterStart) return staleAfterStart
            await this.enterHandoffInternal('human_input')
            const staleAfterHandoff = ensureStillEnabled()
            if (staleAfterHandoff) return staleAfterHandoff
            this.touchActivity()
            const sid = this.requireActiveSession()
            await this.dispatchKeySpec(sid, req.key)
            await this.refreshActivePageMeta()
            await this.captureAndBroadcastSingleFrame()
            return { ok: true, snapshot: this.getSnapshot(), summary: `Pressed ${req.key}.` }
          }
        }
      } catch (err) {
        return {
          ok: false,
          snapshot: this.getSnapshot(),
          error: this.formatSafeError(err),
        }
      }
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queueTail.then(task, task)
    this.queueTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot()
    this.onStateChange?.(snap)
    for (const listener of this.streamListeners) {
      try {
        listener({ type: 'snapshot', data: snap })
      } catch {
        // Ignore broken listener
      }
    }
  }

  private emitFrame(frame: BrowserFrameEvent): void {
    const seq = ++this.frameSeqCounter
    const normalized: BrowserFrameEvent = { ...frame, seq }
    this.latestFrame = {
      data: Buffer.from(normalized.data, 'base64'),
      seq,
      mime: 'image/jpeg',
    }
    for (const listener of this.streamListeners) {
      try {
        listener({ type: 'frame', data: normalized })
      } catch {
        // Ignore broken listener
      }
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
    this.idleExpiresAt = null
  }

  private touchActivity(): void {
    const ts = this.now()
    this.lastActivityAt = ts
    this.clearIdleTimer()
    if (this.status === 'idle' || this.disposed || this.pausedForHuman) return

    const idleMs = clampIdleMs(this.getConfig())
    const targetExpiry = ts + idleMs
    this.idleExpiresAt = targetExpiry
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.disposed || this.status === 'idle') return
      void this.enqueue(async () => {
        // Re-check inside serialized queue so stale timers NEVER close an active or human-held browser!
        if (this.disposed || this.status === 'idle' || this.pausedForHuman) return
        if (this.idleExpiresAt !== null && this.idleExpiresAt > this.now()) return
        await this.teardownBrowserInternal('idle_timeout')
      })
    }, idleMs)
    this.idleTimer.unref?.()
  }

  private makeHandoffDeltaKey(sessionKey: string, targetId: string): string {
    return `${sessionKey}::${targetId}`
  }

  private findSessionKeyByTargetId(targetId: string | null): string | null {
    if (!targetId) return null
    for (const [k, tid] of this.sessionTargets.entries()) {
      if (tid === targetId) return k
    }
    return null
  }

  private getLiveBoundTargetId(sessionKey: string): string | null {
    const tid = this.sessionTargets.get(sessionKey)
    if (!tid) return null
    if (this.tabs.length > 0 && !this.tabs.some(t => t.id === tid)) {
      return null
    }
    return tid
  }

  private getBoundTargetMeta(sessionKey: string): { readonly url: string; readonly title: string } {
    const tid = this.getLiveBoundTargetId(sessionKey)
    if (!tid) return { url: '', title: '' }
    if (tid === this.activeTargetId) {
      return { url: this.currentUrl, title: this.currentTitle }
    }
    const tab = this.tabs.find(t => t.id === tid)
    return tab ? { url: tab.url, title: tab.title } : { url: '', title: '' }
  }

  private clearPendingHandoffDeltasForTarget(targetId: string): void {
    for (const [key, entry] of this.pendingHandoffDeltaByOwner.entries()) {
      if (entry.targetId === targetId) {
        this.pendingHandoffDeltaByOwner.delete(key)
      }
    }
  }

  private consumePendingHandoffDelta(sessionKey: string, targetId: string | null): string | null {
    if (!targetId) return null
    const key = this.makeHandoffDeltaKey(sessionKey, targetId)
    const entry = this.pendingHandoffDeltaByOwner.get(key)
    if (entry && entry.sessionKey === sessionKey && entry.targetId === targetId) {
      this.pendingHandoffDeltaByOwner.delete(key)
      return entry.summary
    }
    return null
  }

  private isTargetUrlSafe(url: string | undefined): boolean {
    if (!url || !url.trim()) return true
    return validateNavigationUrl(url, { blockedLocalPorts: this.getBlockedLocalPorts() }).ok
  }

  private requireActiveSession(): string {
    if (!this.cdp || !this.activeSessionId) {
      throw new Error('No active browser tab session.')
    }
    return this.activeSessionId
  }

  /**
   * Ensure the live active tab has not navigated/redirected to a forbidden URL (`file://`, `chrome://`,
   * Apsis loopback port, or cloud metadata). If forbidden, navigate back to `about:blank` and return reason.
   */
  private async assertLiveActiveUrlSafe(sessionId: string, signal?: AbortSignal): Promise<string | null> {
    if (!this.cdp || this.cdp.isClosed) return 'Browser connection is closed.'
    let liveUrl = this.currentUrl
    try {
      const res = await this.cdp.send<{ result?: { value?: { url?: string; title?: string } } }>(
        'Runtime.evaluate',
        {
          expression: '({ url: String(location.href || ""), title: String(document.title || "") })',
          returnByValue: true,
        },
        { sessionId, timeoutMs: 3000, signal },
      )
      if (typeof res.result?.value?.url === 'string' && res.result.value.url) {
        liveUrl = res.result.value.url
        this.currentUrl = liveUrl
      }
      if (typeof res.result?.value?.title === 'string') {
        this.currentTitle = res.result.value.title
      }
    } catch {
      // Fall back to tracked currentUrl
    }

    if (!liveUrl) return null
    const check = validateNavigationUrl(liveUrl, { blockedLocalPorts: this.getBlockedLocalPorts() })
    if (!check.ok) {
      await this.cdp
        .send('Page.navigate', { url: 'about:blank' }, { sessionId, timeoutMs: 3000 })
        .catch(() => undefined)
      this.currentUrl = 'about:blank'
      this.currentTitle = ''
      this.emitSnapshot()
      return `Blocked active page URL "${liveUrl}": ${check.reason} Navigated tab back to about:blank.`
    }
    return null
  }

  /**
   * Bind/isolate a page target for `sessionKey` so concurrent sessions never silently hijack
   * each other's active browser tab!
   */
  private async ensureSessionTarget(
    sessionKey: string,
    signal?: AbortSignal,
    allowUnsafeReplacementForOpen = false,
  ): Promise<void> {
    if (!this.cdp || this.cdp.isClosed) return
    const liveTargets = await this.cdp.listPageTargets()
    const liveById = new Map(liveTargets.map(t => [t.targetId, t]))

    // Prune closed targets from session map
    for (const [k, tid] of this.sessionTargets.entries()) {
      if (!liveById.has(tid)) {
        this.sessionTargets.delete(k)
        this.clearPendingHandoffDeltasForTarget(tid)
      }
    }

    const ownedByOthers = new Set<string>()
    for (const [k, tid] of this.sessionTargets.entries()) {
      if (k !== sessionKey) ownedByOthers.add(tid)
    }

    const existingBoundId = this.sessionTargets.get(sessionKey)
    if (existingBoundId && liveById.has(existingBoundId)) {
      const target = liveById.get(existingBoundId)!
      if (allowUnsafeReplacementForOpen || this.isTargetUrlSafe(target.url)) {
        if (this.activeTargetId !== existingBoundId) {
          await this.selectTabInternal(existingBoundId, allowUnsafeReplacementForOpen)
        }
        return
      }
    }

    // Prefer current active tab if unclaimed by another session and safe
    if (
      this.activeTargetId &&
      liveById.has(this.activeTargetId) &&
      !ownedByOthers.has(this.activeTargetId) &&
      (allowUnsafeReplacementForOpen || this.isTargetUrlSafe(liveById.get(this.activeTargetId)!.url))
    ) {
      this.sessionTargets.set(sessionKey, this.activeTargetId)
      return
    }

    // Otherwise claim any unclaimed safe tab, or create a brand-new isolated tab for this session!
    const freeSafe = liveTargets.find(t => !ownedByOthers.has(t.targetId) && this.isTargetUrlSafe(t.url))
    if (freeSafe) {
      this.sessionTargets.set(sessionKey, freeSafe.targetId)
      if (this.activeTargetId !== freeSafe.targetId) {
        await this.selectTabInternal(freeSafe.targetId)
      }
      return
    }

    signal?.throwIfAborted()
    const newTargetId = await this.createAndActivateTab('about:blank')
    this.sessionTargets.set(sessionKey, newTargetId)
  }

  private async ensureStarted(options: {
    readonly forceVisible?: boolean
    readonly headless?: boolean
    readonly signal?: AbortSignal
  }): Promise<void> {
    if (this.disposed) {
      throw new Error('Browser service is disposed.')
    }
    if (this.cdp && !this.cdp.isClosed && this.activeSessionId) {
      return
    }

    // Serialize against any in-flight unexpected disconnect / teardown process termination
    // so Windows profile cleanup can NEVER kill a freshly launched browser instance!
    await this.cleanupGate
    if (this.disposed) {
      throw new Error('Browser service is disposed.')
    }
    if (this.cdp && !this.cdp.isClosed && this.activeSessionId) {
      return
    }

    const cfg = this.getConfig()
    const viewport = clampViewport(cfg)
    const customCdpRaw = (cfg.customCdpUrl ?? '').trim()

    const myGen = ++this.launchGeneration
    const launchCtrl = new AbortController()
    this.launchAbortController = launchCtrl
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, launchCtrl.signal, this.disposeAbortController.signal])
      : AbortSignal.any([launchCtrl.signal, this.disposeAbortController.signal])

    this.status = 'starting'
    this.lastError = null
    this.emitSnapshot()

    try {
      mkdirSync(this.downloadsDir, { recursive: true })
    } catch {
      // Non-fatal
    }

    let launchedProc: ManagedBrowserProcess | null = null
    let client: CdpClient | undefined
    let launchedProcOwned = false
    let clientOwned = false
    let resolvedWsUrl: string | undefined
    let nextMode: BrowserRunMode = customCdpRaw
      ? 'remote_cdp'
      : options.forceVisible
        ? 'visible'
        : options.headless !== undefined
          ? options.headless
            ? 'headless'
            : 'visible'
          : cfg.defaultHeadless
            ? 'headless'
            : 'visible'

    try {
      let wsUrl: string
      let nextExeLabel: string

      if (customCdpRaw) {
        const blockedLocalPorts = this.getBlockedLocalPorts()
        const validated = validateCustomCdpUrl(customCdpRaw, { blockedLocalPorts })
        if (!validated.ok) {
          throw new Error(validated.reason)
        }
        const resolved = await this.deps.resolveEndpoint(validated.normalizedUrl, {
          blockedLocalPorts,
          ...(this.deps.fetchFn ? { fetchFn: this.deps.fetchFn } : {}),
          signal: combinedSignal,
        })
        wsUrl = resolved.wsUrl
        resolvedWsUrl = wsUrl
        nextMode = 'remote_cdp'
        nextExeLabel = resolved.browser ?? 'Remote CDP'
      } else {
        const headless = options.forceVisible
          ? false
          : options.headless !== undefined
            ? options.headless
            : Boolean(cfg.defaultHeadless)
        const exe = this.deps.discoverExecutable(cfg.executablePath || undefined)
        launchedProc = await this.deps.launchBrowser({
          executablePath: exe.executablePath,
          executableLabel: exe.label,
          profileDir: this.profileDir,
          headless,
          viewport,
          signal: combinedSignal,
        })
        nextMode = headless ? 'headless' : 'visible'
        nextExeLabel = exe.label
        wsUrl = launchedProc.wsUrl
        resolvedWsUrl = wsUrl
      }

      if (this.disposed || this.launchGeneration !== myGen) {
        throw new Error('Browser startup cancelled because service was disposed or superseded.')
      }

      client = await this.deps.connectCdp(wsUrl, {
        ...(this.deps.webSocketFactory ? { webSocketFactory: this.deps.webSocketFactory } : {}),
        downloadsDir: this.downloadsDir,
        // NEVER override user's download directory on external remote_cdp browsers!
        enableDownloadBehavior: nextMode !== 'remote_cdp',
        requestUrlPolicy: (url, resourceType) =>
          validateInterceptedRequestUrl(url, resourceType, {
            blockedLocalPorts: this.getBlockedLocalPorts(),
          }),
        signal: combinedSignal,
        onDisconnect: reason => {
          if (this.launchGeneration !== myGen || !client || this.cdp !== client) return
          void this.handleUnexpectedDisconnect(reason)
        },
      })

      if (this.disposed || this.launchGeneration !== myGen) {
        throw new Error('Browser startup cancelled because service was disposed or superseded.')
      }

      // Transfer single-owner process/client handles to `this` so catch never double-terminates.
      const ownedClient = client
      this.managedProcess = launchedProc
      this.mode = nextMode
      this.executableLabel = nextExeLabel
      this.cdp = ownedClient
      launchedProcOwned = true
      clientOwned = true

      this.cdpFrameUnsub = ownedClient.onScreencastFrame(frame => {
        this.emitFrame(frame)
      })
      this.cdpEventUnsub = ownedClient.onEvent(ev => {
        if (ev.method === 'Target.targetDestroyed') {
          const destroyedId = typeof ev.params?.targetId === 'string' ? ev.params.targetId : ''
          if (destroyedId) {
            for (const [k, tid] of this.sessionTargets.entries()) {
              if (tid === destroyedId) this.sessionTargets.delete(k)
            }
            this.clearPendingHandoffDeltasForTarget(destroyedId)
          }
        }
        if (
          ev.method === 'Target.targetCreated' ||
          ev.method === 'Target.targetDestroyed' ||
          ev.method === 'Target.targetInfoChanged'
        ) {
          void this.refreshTabsList().catch(() => undefined)
        }
      })

      // Attach ONLY to a target whose URL passes validateNavigationUrl; otherwise create a fresh about:blank tab!
      const existingPages = await ownedClient.listPageTargets()
      const firstSafePage = existingPages.find(t => this.isTargetUrlSafe(t.url))
      if (firstSafePage) {
        this.activeTargetId = firstSafePage.targetId
        this.activeSessionId = await ownedClient.attachTarget(firstSafePage.targetId)
      } else {
        const created = await ownedClient.createTarget('about:blank')
        this.activeTargetId = created.targetId
        this.activeSessionId = created.sessionId
      }

      if (this.mode === 'headless') {
        await ownedClient
          .send(
            'Emulation.setDeviceMetricsOverride',
            {
              width: viewport.width,
              height: viewport.height,
              deviceScaleFactor: 1,
              mobile: false,
            },
            { sessionId: this.activeSessionId },
          )
          .catch(() => undefined)
      }

      this.status = this.pausedForHuman ? 'paused_for_human' : 'running'
      this.lastError = null
      await this.refreshTabsList()
      await this.refreshActivePageMeta()
      this.touchActivity()
      this.emitSnapshot()

      if (this.streamListeners.size > 0) {
        await this.ensureScreencastRunning()
      }
    } catch (err) {
      if (this.launchAbortController === launchCtrl) {
        this.launchAbortController = null
      }
      // Single-owner idempotent cleanup for unowned launch resources (prevents double termination!)
      const unownedProc = launchedProcOwned ? null : launchedProc
      const unownedClient = clientOwned ? undefined : client
      launchedProcOwned = true
      clientOwned = true
      if (unownedProc || unownedClient) {
        await this.runCleanupSerialized(async () => {
          if (nextMode === 'remote_cdp') {
            if (unownedClient) {
              await unownedClient.close({ closeBrowser: false }).catch(() => undefined)
            }
          } else if (unownedProc) {
            await this.deps.terminateProcess(
              unownedProc.child,
              unownedClient ? () => unownedClient.close({ closeBrowser: true }) : undefined,
              { profileDir: this.profileDir },
            )
          } else if (unownedClient) {
            await unownedClient.close({ closeBrowser: false }).catch(() => undefined)
          }
        })
      }
      const safeMsg = sanitizeCdpErrorMessage(err, [customCdpRaw, resolvedWsUrl])
      if (!this.disposed && this.launchGeneration === myGen) {
        await this.teardownBrowserInternal('launch_failed', safeMsg)
      }
      throw new Error(safeMsg)
    } finally {
      if (this.launchAbortController === launchCtrl) {
        this.launchAbortController = null
      }
    }
  }

  private async handleUnexpectedDisconnect(reason: string): Promise<void> {
    if (this.disposed) return
    const proc = this.managedProcess
    const prevMode = this.mode
    const safeReason = sanitizeCdpErrorMessage(reason, [this.getConfig().customCdpUrl])

    this.clearIdleTimer()
    this.cdpFrameUnsub?.()
    this.cdpFrameUnsub = null
    this.cdpEventUnsub?.()
    this.cdpEventUnsub = null
    this.cdp = null
    this.managedProcess = null
    this.activeTargetId = null
    this.activeSessionId = null
    this.screencastSessionId = null
    this.tabs = []
    this.currentUrl = ''
    this.currentTitle = ''
    this.pausedForHuman = false
    this.pauseReason = null
    this.handoffBaseline = null
    this.sessionTargets.clear()
    this.pendingHandoffDeltaByOwner.clear()
    this.latestFrame = null
    this.status = 'idle'
    this.lastError = safeReason
    this.emitSnapshot()

    // Reap locally owned browser child process strictly through `cleanupGate` so a subsequent
    // start waits for old process + Windows profile cleanup to finish before spawning a new browser!
    if (prevMode !== 'remote_cdp' && proc) {
      await this.runCleanupSerialized(async () => {
        await this.deps.terminateProcess(proc.child, undefined, { profileDir: this.profileDir })
      })
    }
  }

  private async teardownBrowserInternal(_reason: string, errorMessage?: string): Promise<void> {
    this.clearIdleTimer()
    await this.stopScreencastIfRunning()

    const client = this.cdp
    const proc = this.managedProcess
    const currentMode = this.mode

    this.cdpFrameUnsub?.()
    this.cdpFrameUnsub = null
    this.cdpEventUnsub?.()
    this.cdpEventUnsub = null
    this.cdp = null
    this.managedProcess = null
    this.activeTargetId = null
    this.activeSessionId = null
    this.screencastSessionId = null
    this.tabs = []
    this.currentUrl = ''
    this.currentTitle = ''
    this.pausedForHuman = false
    this.pauseReason = null
    this.handoffBaseline = null
    this.sessionTargets.clear()
    this.pendingHandoffDeltaByOwner.clear()
    this.latestFrame = null

    if (currentMode === 'remote_cdp') {
      if (client) {
        await client.close({ closeBrowser: false }).catch(() => undefined)
      }
    } else if (proc || client) {
      await this.runCleanupSerialized(async () => {
        await this.deps.terminateProcess(
          proc?.child,
          client ? () => client.close({ closeBrowser: true }) : undefined,
          { profileDir: this.profileDir },
        )
      })
    }

    this.status = errorMessage && !this.disposed ? 'error' : 'idle'
    this.lastError = this.disposed ? null : (errorMessage ? this.formatSafeError(errorMessage) : null)
    this.emitSnapshot()
  }

  private async popOutVisibleInternal(): Promise<string> {
    const cfg = this.getConfig()
    if (this.status === 'idle' || this.status === 'error' || !this.cdp || this.cdp.isClosed) {
      await this.ensureStarted({ forceVisible: !cfg.customCdpUrl?.trim() })
      if (this.cdp && this.activeSessionId) {
        await this.cdp.send('Page.bringToFront', {}, { sessionId: this.activeSessionId }).catch(() => undefined)
      }
      await this.enterHandoffInternal('visible_window')
      return this.mode === 'remote_cdp'
        ? 'Connected to remote CDP browser and brought window to front for human control.'
        : 'Launched visible browser window with persistent profile for human control.'
    }

    if (this.mode === 'remote_cdp' || this.mode === 'visible') {
      if (this.cdp && this.activeSessionId) {
        await this.cdp.send('Page.bringToFront', {}, { sessionId: this.activeSessionId }).catch(() => undefined)
      }
      await this.enterHandoffInternal('visible_window')
      return this.mode === 'remote_cdp'
        ? 'Brought external remote CDP browser window to front for human control (non-destructive).'
        : 'Brought visible browser window to front for human control.'
    }

    // Transition managed headless -> visible reusing `$DSH_HOME/browser-profile/` so logins/cookies persist
    await this.refreshTabsList()
    await this.refreshActivePageMeta()
    const ownerSessionKey =
      this.handoffBaseline?.ownerSessionKey ?? this.findSessionKeyByTargetId(this.activeTargetId)
    const activeOwnerBeforePop = this.findSessionKeyByTargetId(this.activeTargetId)
    const activeOwnedByOtherBeforePop = Boolean(
      ownerSessionKey && activeOwnerBeforePop && activeOwnerBeforePop !== ownerSessionKey,
    )
    const savedTabs = this.tabs
      .map(t => t.url)
      .filter(u => validateNavigationUrl(u, { blockedLocalPorts: this.getBlockedLocalPorts() }).ok)
    const activeIdx = Math.max(
      0,
      this.tabs.findIndex(t => t.id === this.activeTargetId),
    )
    const ownerMetaBeforePop =
      activeOwnedByOtherBeforePop && ownerSessionKey ? this.getBoundTargetMeta(ownerSessionKey) : null
    const preBaseline: HandoffBaseline = this.handoffBaseline
      ? {
          ...this.handoffBaseline,
          tabUrls: [...savedTabs],
        }
      : {
          ownerSessionKey,
          targetId: activeOwnedByOtherBeforePop ? null : this.activeTargetId,
          url: ownerMetaBeforePop ? ownerMetaBeforePop.url : this.currentUrl,
          title: ownerMetaBeforePop ? ownerMetaBeforePop.title : this.currentTitle,
          tabUrls: [...savedTabs],
        }

    await this.teardownBrowserInternal('pop_out_relaunch')
    await this.ensureStarted({ forceVisible: true })

    if (savedTabs.length > 0 && this.cdp && this.activeSessionId) {
      const firstUrl = savedTabs[0]!
      if (firstUrl && firstUrl !== 'about:blank') {
        await this.navigateActiveTab(firstUrl).catch(() => undefined)
      }
      const createdTargetIds: string[] = this.activeTargetId ? [this.activeTargetId] : []
      for (let i = 1; i < savedTabs.length; i += 1) {
        const u = savedTabs[i]!
        try {
          const created = await this.cdp.createTarget(u)
          createdTargetIds.push(created.targetId)
        } catch {
          // Non-fatal tab restore
        }
      }
      const targetToActivate = createdTargetIds[activeIdx] ?? createdTargetIds[0]
      if (targetToActivate && targetToActivate !== this.activeTargetId) {
        await this.selectTabInternal(targetToActivate).catch(() => undefined)
      }
    }

    if (ownerSessionKey && this.activeTargetId) {
      this.sessionTargets.set(ownerSessionKey, this.activeTargetId)
    }

    if (this.cdp && this.activeSessionId) {
      await this.cdp.send('Page.bringToFront', {}, { sessionId: this.activeSessionId }).catch(() => undefined)
    }

    this.handoffBaseline = { ...preBaseline, targetId: this.activeTargetId }
    this.pausedForHuman = true
    this.pauseReason = 'visible_window'
    this.status = 'paused_for_human'
    this.clearIdleTimer()
    await this.refreshTabsList()
    await this.refreshActivePageMeta()
    this.emitSnapshot()
    return `Reopened ${String(Math.max(1, savedTabs.length))} tab URL(s) in a visible window using the persistent profile (cookies/logins preserved; unsaved in-page form drafts are not preserved across headless-to-visible relaunch).`
  }

  private async enterHandoffInternal(reason: string, explicitOwnerSessionKey?: string): Promise<void> {
    if (!this.cdp || this.cdp.isClosed || !this.activeTargetId || !this.activeSessionId) {
      throw new Error('Cannot enter human handoff without an active browser connection and page.')
    }
    if (!this.pausedForHuman) {
      await this.refreshTabsList().catch(() => undefined)
      await this.refreshActivePageMeta().catch(() => undefined)
      const ownerSessionKey =
        explicitOwnerSessionKey ?? this.findSessionKeyByTargetId(this.activeTargetId)
      this.handoffBaseline = {
        ownerSessionKey,
        targetId: this.activeTargetId,
        url: this.currentUrl,
        title: this.currentTitle,
        tabUrls: this.tabs.map(t => t.url),
      }
    }
    this.pausedForHuman = true
    this.pauseReason = reason
    this.status = 'paused_for_human'
    this.clearIdleTimer()
    this.emitSnapshot()
  }

  private async exitHandoffInternal(): Promise<string> {
    const baseline = this.handoffBaseline
    const ownerSessionKey = baseline?.ownerSessionKey ?? null
    this.pausedForHuman = false
    this.pauseReason = null
    this.handoffBaseline = null

    let latestTargets: ReadonlyArray<{
      readonly targetId: string
      readonly title: string
      readonly url: string
    }> = []

    if (this.cdp && !this.cdp.isClosed) {
      this.status = 'running'
      // Re-sync live page targets in case the user switched or closed tabs in the visible window!
      const liveTargets = await this.cdp.listPageTargets().catch(() => [])
      const liveIds = new Set(liveTargets.map(t => t.targetId))
      for (const [k, tid] of this.sessionTargets.entries()) {
        if (!liveIds.has(tid)) {
          this.sessionTargets.delete(k)
          this.clearPendingHandoffDeltasForTarget(tid)
        }
      }
      const activeStillAlive =
        this.activeTargetId !== null &&
        liveTargets.some(t => t.targetId === this.activeTargetId && this.isTargetUrlSafe(t.url))

      if (!activeStillAlive) {
        const ownOrFreeFallback =
          (ownerSessionKey
            ? liveTargets.find(
                t =>
                  this.findSessionKeyByTargetId(t.targetId) === ownerSessionKey &&
                  this.isTargetUrlSafe(t.url),
              )
            : undefined) ??
          liveTargets.find(t => {
            const owner = this.findSessionKeyByTargetId(t.targetId)
            return (!owner || owner === ownerSessionKey) && this.isTargetUrlSafe(t.url)
          })
        const safeFallback = ownOrFreeFallback ?? liveTargets.find(t => this.isTargetUrlSafe(t.url))
        if (safeFallback) {
          this.activeTargetId = safeFallback.targetId
          this.activeSessionId = await this.cdp.attachTarget(safeFallback.targetId)
          await this.cdp.activateTarget(safeFallback.targetId).catch(() => undefined)
        } else {
          const created = await this.cdp.createTarget('about:blank')
          this.activeTargetId = created.targetId
          this.activeSessionId = created.sessionId
        }
        if (this.streamListeners.size > 0) {
          await this.ensureScreencastRunning()
        }
      }

      await this.refreshTabsList().catch(() => undefined)
      await this.refreshActivePageMeta().catch(() => undefined)
      latestTargets = await this.cdp.listPageTargets().catch(() => liveTargets)
    }

    const existingOwnerOfActive = this.findSessionKeyByTargetId(this.activeTargetId)
    const activeOwnedByOther = Boolean(
      ownerSessionKey &&
        existingOwnerOfActive !== null &&
        existingOwnerOfActive !== ownerSessionKey,
    )

    // B01: Determine the handoff owner's target FIRST. If the active tab belongs to another
    // session, NEVER read that foreign tab's URL or title into the original session's summary.
    let deltaSummary: string
    if (activeOwnedByOther && ownerSessionKey) {
      const ownerTargetId = this.getLiveBoundTargetId(ownerSessionKey)
      const ownerLiveTarget = ownerTargetId
        ? latestTargets.find(t => t.targetId === ownerTargetId)
        : undefined
      if (ownerLiveTarget) {
        const ownerUrl = ownerLiveTarget.url || ''
        const ownerTitle = ownerLiveTarget.title || ''
        const parts: string[] = []
        if (baseline) {
          if (baseline.url !== ownerUrl) {
            parts.push(
              `URL changed from "${baseline.url || 'about:blank'}" to "${ownerUrl || 'about:blank'}"`,
            )
          }
          if (baseline.title !== ownerTitle) {
            parts.push(`title is now "${ownerTitle}"`)
          }
        }
        deltaSummary =
          parts.length > 0
            ? `User handed back browser control: ${parts.join('; ')}.`
            : `User handed back browser control on "${ownerTitle || ownerUrl || 'about:blank'}".`

        const deltaKey = this.makeHandoffDeltaKey(ownerSessionKey, ownerLiveTarget.targetId)
        this.pendingHandoffDeltaByOwner.set(deltaKey, {
          sessionKey: ownerSessionKey,
          targetId: ownerLiveTarget.targetId,
          summary: deltaSummary,
        })
      } else {
        deltaSummary = 'User handed back browser control (previous session tab is no longer open).'
      }
    } else {
      const parts: string[] = []
      if (baseline) {
        if (baseline.url !== this.currentUrl) {
          parts.push(
            `URL changed from "${baseline.url || 'about:blank'}" to "${this.currentUrl || 'about:blank'}"`,
          )
        }
        if (baseline.title !== this.currentTitle) {
          parts.push(`title is now "${this.currentTitle}"`)
        }
        const tabDelta = this.tabs.length - baseline.tabUrls.length
        if (tabDelta > 0) parts.push(`opened ${String(tabDelta)} tab(s)`)
        else if (tabDelta < 0) parts.push(`closed ${String(-tabDelta)} tab(s)`)
      }
      deltaSummary =
        parts.length > 0
          ? `User handed back browser control: ${parts.join('; ')}.`
          : `User handed back browser control on "${this.currentTitle || this.currentUrl || 'about:blank'}".`

      if (ownerSessionKey && this.activeTargetId) {
        this.sessionTargets.set(ownerSessionKey, this.activeTargetId)
        const deltaKey = this.makeHandoffDeltaKey(ownerSessionKey, this.activeTargetId)
        this.pendingHandoffDeltaByOwner.set(deltaKey, {
          sessionKey: ownerSessionKey,
          targetId: this.activeTargetId,
          summary: deltaSummary,
        })
      }
    }

    this.emitSnapshot()
    return deltaSummary
  }

  private async ensureScreencastRunning(): Promise<void> {
    if (!this.cdp || this.cdp.isClosed || !this.activeSessionId || this.streamListeners.size === 0 || this.disposed) {
      return
    }
    const targetSid = this.activeSessionId
    if (this.screencastSessionId === targetSid) return
    await this.stopScreencastIfRunning()

    if (!this.cdp || this.cdp.isClosed || this.streamListeners.size === 0 || this.disposed || this.activeSessionId !== targetSid) {
      return
    }

    const viewport = clampViewport(this.getConfig())
    this.screencastSessionId = targetSid
    const client = this.cdp
    await client
      .startScreencast(targetSid, {
        maxWidth: viewport.width,
        maxHeight: viewport.height,
        quality: 65,
        everyNthFrame: 2,
      })
      .catch(() => {
        if (this.screencastSessionId === targetSid) this.screencastSessionId = null
      })

    // Re-check after async start: if all subscribers unsubscribed mid-flight, stop immediately!
    if (
      this.streamListeners.size === 0 ||
      this.disposed ||
      this.activeSessionId !== targetSid ||
      this.cdp !== client
    ) {
      if (this.screencastSessionId === targetSid) this.screencastSessionId = null
      if (!client.isClosed) {
        await client.stopScreencast(targetSid).catch(() => undefined)
      }
    }
  }

  private async stopScreencastIfRunning(): Promise<void> {
    if (!this.screencastSessionId) return
    const prevSid = this.screencastSessionId
    this.screencastSessionId = null
    if (this.cdp && !this.cdp.isClosed) {
      await this.cdp.stopScreencast(prevSid).catch(() => undefined)
    }
  }

  private async captureAndBroadcastSingleFrame(): Promise<void> {
    if (!this.cdp || this.cdp.isClosed || !this.activeSessionId) return
    if (this.streamListeners.size === 0) return
    try {
      const shot = await this.cdp.send<{ data?: string }>(
        'Page.captureScreenshot',
        { format: 'jpeg', quality: 65 },
        { sessionId: this.activeSessionId, timeoutMs: 5000 },
      )
      if (typeof shot.data === 'string' && shot.data.length > 0) {
        const viewport = clampViewport(this.getConfig())
        this.emitFrame({
          seq: 0,
          mime: 'image/jpeg',
          data: shot.data,
          width: viewport.width,
          height: viewport.height,
          ts: this.now(),
        })
      }
    } catch {
      // Non-fatal preview refresh
    }
  }

  private saveScreenshotToDisk(buf: Buffer): string {
    mkdirSync(this.screenshotsDir, { recursive: true })
    const fileName = `shot-${String(this.now())}-${String(++this.frameSeqCounter)}.jpg`
    const fullPath = join(this.screenshotsDir, fileName)
    writeFileSync(fullPath, buf)

    // Prune oldest files beyond MAX_RETAINED_SCREENSHOTS
    try {
      const entries = readdirSync(this.screenshotsDir)
        .filter(name => name.endsWith('.jpg') || name.endsWith('.png'))
        .map(name => {
          const p = join(this.screenshotsDir, name)
          let mtimeMs = 0
          try {
            mtimeMs = statSync(p).mtimeMs
          } catch {
            mtimeMs = 0
          }
          return { p, mtimeMs }
        })
        .sort((a, b) => a.mtimeMs - b.mtimeMs)
      while (entries.length > MAX_RETAINED_SCREENSHOTS) {
        const oldest = entries.shift()
        if (oldest) {
          try {
            unlinkSync(oldest.p)
          } catch {
            // Ignore cleanup failure
          }
        }
      }
    } catch {
      // Non-fatal pruning error
    }

    return fullPath
  }

  private async refreshTabsList(): Promise<void> {
    if (!this.cdp || this.cdp.isClosed) {
      this.tabs = []
      return
    }
    const targets = await this.cdp.listPageTargets()
    this.tabs = targets.map(t => ({
      id: t.targetId,
      title: t.title || t.url || 'Untitled',
      url: t.url || '',
      active: t.targetId === this.activeTargetId,
    }))
    const activeTab = this.tabs.find(t => t.active)
    if (activeTab) {
      if (activeTab.url) this.currentUrl = activeTab.url
      if (activeTab.title) this.currentTitle = activeTab.title
    }
  }

  private async refreshActivePageMeta(): Promise<void> {
    if (!this.cdp || this.cdp.isClosed || !this.activeSessionId) return
    try {
      const res = await this.cdp.send<{ result?: { value?: { url?: string; title?: string } } }>(
        'Runtime.evaluate',
        {
          expression: '({ url: String(location.href || ""), title: String(document.title || "") })',
          returnByValue: true,
        },
        { sessionId: this.activeSessionId, timeoutMs: 3000 },
      )
      const val = res.result?.value
      if (val && typeof val === 'object') {
        if (typeof val.url === 'string') this.currentUrl = val.url
        if (typeof val.title === 'string') this.currentTitle = val.title
      }
    } catch {
      // Fallback to Target.getTargets info
    }
    this.tabs = this.tabs.map(t =>
      t.id === this.activeTargetId
        ? { ...t, url: this.currentUrl || t.url, title: this.currentTitle || t.title, active: true }
        : { ...t, active: false },
    )
  }

  private async runAndWaitForNavigation(
    client: NonNullable<ApsisBrowserManager['cdp']>,
    sid: string,
    trigger: () => Promise<void>,
    signal?: AbortSignal,
    historyExpectation?: { readonly expectedEntryId: number; readonly expectedIndex: number },
  ): Promise<boolean> {
    let mainFrameId: string | undefined
    try {
      const tree = (await client.send('Page.getFrameTree', {}, { sessionId: sid, timeoutMs: 1000 })) as
        | { readonly frameTree?: { readonly frame?: { readonly id?: string } } }
        | undefined
      if (typeof tree?.frameTree?.frame?.id === 'string' && tree.frameTree.frame.id) {
        mainFrameId = tree.frameTree.frame.id
      }
    } catch {
      // Optional in minimal mock CDP rigs; fall back to inspecting `frame.parentId`.
    }

    let committed = false
    let disposed = false
    let resolveNav: (() => void) | undefined
    const navDone = new Promise<void>(r => {
      resolveNav = r
    })

    const confirmHistoryReached = async (): Promise<boolean> => {
      if (!historyExpectation) return true
      try {
        const curHist = (await client.send(
          'Page.getNavigationHistory',
          {},
          { sessionId: sid, timeoutMs: 800 },
        )) as
          | {
              readonly currentIndex?: number
              readonly entries?: ReadonlyArray<{ readonly id: number }>
            }
          | undefined
        if (curHist && typeof curHist.currentIndex === 'number' && Array.isArray(curHist.entries)) {
          const active = curHist.entries[curHist.currentIndex]
          if (active && typeof active.id === 'number') {
            return active.id === historyExpectation.expectedEntryId
          }
          return curHist.currentIndex === historyExpectation.expectedIndex
        }
      } catch {
        // Verification failed or timed out — keep waiting rather than assuming stale load committed.
      }
      return false
    }

    const markCommittedIfVerified = (): void => {
      if (committed || disposed) return
      if (!historyExpectation) {
        committed = true
        resolveNav?.()
        return
      }
      void confirmHistoryReached().then(reached => {
        if (reached && !committed && !disposed) {
          committed = true
          resolveNav?.()
        }
      })
    }

    const unsub = client.onEvent(ev => {
      if (ev.sessionId !== sid || committed || disposed) return
      if (ev.method === 'Page.loadEventFired' || ev.method === 'Page.domContentEventFired') {
        // Unattributed load events may belong to a late previous-page load; verify history commit first!
        markCommittedIfVerified()
        return
      }
      if (ev.method === 'Page.frameNavigated') {
        const frame = (ev.params as { readonly frame?: { readonly id?: string; readonly parentId?: string } } | undefined)?.frame
        if (frame?.parentId) return
        if (mainFrameId && frame?.id && frame.id !== mainFrameId) return
        markCommittedIfVerified()
        return
      }
      if (ev.method === 'Page.navigatedWithinDocument') {
        const frameId = (ev.params as { readonly frameId?: string } | undefined)?.frameId
        if (mainFrameId && frameId && frameId !== mainFrameId) return
        markCommittedIfVerified()
      }
    })
    try {
      await trigger()
      await Promise.race([navDone, sleepAbortable(2500, signal).catch(() => undefined)])
    } finally {
      disposed = true
      unsub()
    }
    return committed
  }

  private async navigateActiveTab(normalizedUrl: string, signal?: AbortSignal): Promise<void> {
    const sid = this.requireActiveSession()
    const client = this.cdp!
    let resolveLoad: (() => void) | undefined
    const loaded = new Promise<void>(r => {
      resolveLoad = r
    })
    const unsub = client.onEvent(ev => {
      if (ev.sessionId === sid && (ev.method === 'Page.loadEventFired' || ev.method === 'Page.domContentEventFired')) {
        resolveLoad?.()
      }
    })
    try {
      const navRes = await client.send<{ errorText?: string }>(
        'Page.navigate',
        { url: normalizedUrl },
        { sessionId: sid, signal },
      )
      if (typeof navRes.errorText === 'string' && navRes.errorText) {
        throw new Error(`Navigation failed: ${navRes.errorText}`)
      }
      await Promise.race([loaded, sleepAbortable(2500, signal).catch(() => undefined)])
    } finally {
      unsub()
    }
    this.currentUrl = normalizedUrl
    await this.refreshTabsList().catch(() => undefined)
    await this.refreshActivePageMeta().catch(() => undefined)
    this.emitSnapshot()
  }

  private async createAndActivateTab(normalizedUrl: string): Promise<string> {
    const client = this.cdp!
    const { targetId, sessionId } = await client.createTarget(normalizedUrl)
    await client.activateTarget(targetId).catch(() => undefined)
    this.activeTargetId = targetId
    this.activeSessionId = sessionId
    this.currentUrl = normalizedUrl
    if (this.mode === 'headless') {
      const vp = clampViewport(this.getConfig())
      await client
        .send(
          'Emulation.setDeviceMetricsOverride',
          { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false },
          { sessionId },
        )
        .catch(() => undefined)
    }
    await this.refreshTabsList()
    await this.refreshActivePageMeta()
    if (this.streamListeners.size > 0) {
      await this.ensureScreencastRunning()
    }
    this.emitSnapshot()
    return targetId
  }

  private async selectTabInternal(tabId: string, allowUnsafeUrl = false): Promise<void> {
    const client = this.cdp!
    const targets = await client.listPageTargets()
    const found = targets.find(t => t.targetId === tabId)
    if (!found) {
      throw new Error(`Tab "${tabId}" not found.`)
    }
    if (!allowUnsafeUrl && !this.isTargetUrlSafe(found.url)) {
      throw new Error(`Refused to attach to tab "${tabId}" with restricted URL "${found.url}".`)
    }
    const sid = await client.attachTarget(tabId)
    await client.activateTarget(tabId).catch(() => undefined)
    this.activeTargetId = tabId
    this.activeSessionId = sid
    await this.refreshTabsList()
    await this.refreshActivePageMeta()
    if (this.streamListeners.size > 0) {
      await this.ensureScreencastRunning()
    }
    this.emitSnapshot()
  }

  private async closeTabInternal(tabId: string): Promise<void> {
    const client = this.cdp!
    for (const [k, tid] of this.sessionTargets.entries()) {
      if (tid === tabId) this.sessionTargets.delete(k)
    }
    this.clearPendingHandoffDeltasForTarget(tabId)
    await client.closeTarget(tabId)
    const remaining = await client.listPageTargets()
    if (remaining.length === 0) {
      if (this.mode === 'remote_cdp') {
        await this.teardownBrowserInternal('all_tabs_closed')
      } else {
        const created = await client.createTarget('about:blank')
        this.activeTargetId = created.targetId
        this.activeSessionId = created.sessionId
      }
    } else if (this.activeTargetId === tabId) {
      const safeNext = remaining.find(t => this.isTargetUrlSafe(t.url))
      if (safeNext) {
        this.activeTargetId = safeNext.targetId
        this.activeSessionId = await client.attachTarget(safeNext.targetId)
        await client.activateTarget(safeNext.targetId).catch(() => undefined)
      } else {
        const created = await client.createTarget('about:blank')
        this.activeTargetId = created.targetId
        this.activeSessionId = created.sessionId
      }
    }
    await this.refreshTabsList().catch(() => undefined)
    await this.refreshActivePageMeta().catch(() => undefined)
    if (this.streamListeners.size > 0) {
      await this.ensureScreencastRunning()
    }
    this.emitSnapshot()
  }

  private async dispatchKeySpec(sessionId: string, rawKey: string, signal?: AbortSignal): Promise<void> {
    const spec = parseKeySpec(rawKey)
    await this.cdp!.send(
      'Input.dispatchKeyEvent',
      {
        type: 'rawKeyDown',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
        modifiers: spec.modifiers,
        ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
      },
      { sessionId, signal },
    )
    await this.cdp!.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key: spec.key,
        code: spec.code,
        windowsVirtualKeyCode: spec.keyCode,
        nativeVirtualKeyCode: spec.keyCode,
        modifiers: spec.modifiers,
      },
      { sessionId, signal },
    )
  }

  private async evaluateJson<T>(sessionId: string, expression: string, signal?: AbortSignal): Promise<T> {
    const res = await this.cdp!.send<{
      result?: { value?: T; description?: string; type?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }>(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      { sessionId, signal },
    )
    if (res.exceptionDetails) {
      const errText =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Page evaluation error'
      throw new Error(errText)
    }
    return res.result?.value as T
  }

  private async dispatchToolActionConnected(
    input: BrowserToolInput,
    sessionKey: string,
    signal?: AbortSignal,
    execContext?: BrowserToolExecutionContext,
    boundTargetId?: string | null,
  ): Promise<BrowserToolResult> {
    const sid = this.requireActiveSession()
    const client = this.cdp!

    switch (input.action) {
      case 'open': {
        const check = validateNavigationUrl(input.url ?? '', {
          blockedLocalPorts: this.getBlockedLocalPorts(),
        })
        if (!check.ok) return this.buildToolError('open', check.reason)
        const prevUrl = this.currentUrl
        await this.navigateActiveTab(check.normalizedUrl, signal)
        // Re-verify post-redirect final URL
        const blockedAfter = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blockedAfter) return this.buildToolError('open', blockedAfter)
        await this.captureAndBroadcastSingleFrame()
        return this.buildToolOk(
          'open',
          prevUrl && prevUrl !== this.currentUrl
            ? `Navigated from ${prevUrl} to ${this.currentUrl} ("${this.currentTitle}").`
            : `Opened ${this.currentUrl} ("${this.currentTitle}").`,
        )
      }

      case 'snapshot': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('snapshot', blocked)
        const snap = await this.evaluateJson<{
          url: string
          title: string
          elements: BrowserSnapshotElement[]
        }>(sid, buildSnapshotScript(), signal)
        if (snap?.url) this.currentUrl = snap.url
        if (snap?.title !== undefined) this.currentTitle = snap.title
        this.emitSnapshot()
        const elements = Array.isArray(snap?.elements) ? snap.elements : []
        return {
          ...this.buildToolOk(
            'snapshot',
            `Captured ${String(elements.length)} interactive elements on "${this.currentTitle || this.currentUrl}".`,
          ),
          elements,
        }
      }

      case 'read': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('read', blocked)
        const offset = Math.max(0, Math.floor(input.offset ?? 0))
        const maxChars = Math.max(200, Math.min(30_000, Math.floor(input.maxChars ?? 6000)))
        const readRes = await this.evaluateJson<{
          url: string
          title: string
          content: string
          totalChars: number
          nextOffset: number | null
        }>(sid, buildReadScript(offset, maxChars), signal)
        if (readRes?.url) this.currentUrl = readRes.url
        if (readRes?.title !== undefined) this.currentTitle = readRes.title
        const content = readRes?.content ?? ''
        const totalChars = readRes?.totalChars ?? content.length
        const nextOffset = readRes?.nextOffset ?? null
        return {
          ...this.buildToolOk(
            'read',
            `Extracted ${String(content.length)}/${String(totalChars)} chars from "${this.currentTitle || this.currentUrl}"${nextOffset !== null ? ` (nextOffset=${String(nextOffset)})` : ''}.`,
          ),
          content,
          totalChars,
          nextOffset,
        }
      }

      case 'click': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('click', blocked)
        if (!input.ref && !input.selector) {
          return this.buildToolError('click', 'click requires "ref" (e.g. "e3") or CSS "selector".')
        }
        const located = await this.evaluateJson<{
          found: boolean
          x?: number
          y?: number
        }>(sid, buildLocateElementScript(input.ref, input.selector), signal)
        if (!located?.found || typeof located.x !== 'number' || typeof located.y !== 'number') {
          return this.buildToolError(
            'click',
            `Element not found (${input.ref ? `ref="${input.ref}"` : `selector="${input.selector}"`}). Run snapshot first.`,
          )
        }
        const prevUrl = this.currentUrl
        await client.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseMoved', x: located.x, y: located.y, button: 'none' },
          { sessionId: sid, signal },
        )
        await client.send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: located.x, y: located.y, button: 'left', clickCount: 1 },
          { sessionId: sid, signal },
        )
        await client.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: located.x, y: located.y, button: 'left', clickCount: 1 },
          { sessionId: sid, signal },
        )
        await sleepAbortable(150, signal).catch(() => undefined)
        await this.refreshActivePageMeta()
        await this.refreshTabsList().catch(() => undefined)
        await this.captureAndBroadcastSingleFrame()
        this.emitSnapshot()
        return this.buildToolOk(
          'click',
          prevUrl !== this.currentUrl
            ? `Clicked ${input.ref ?? input.selector}; navigated to ${this.currentUrl}.`
            : `Clicked ${input.ref ?? input.selector} at (${String(located.x)}, ${String(located.y)}).`,
        )
      }

      case 'type': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('type', blocked)
        if (!input.ref && !input.selector) {
          return this.buildToolError('type', 'type requires "ref" or CSS "selector".')
        }
        if (typeof input.text !== 'string') {
          return this.buildToolError('type', 'type requires string "text".')
        }
        const focusResult = await this.evaluateJson<{
          status: 'ok' | 'not_found' | 'sensitive_target' | 'sensitive_active' | 'focus_failed' | 'focus_mismatch'
          descriptor?: SensitiveFieldDescriptor
        }>(sid, buildAtomicFocusAndVerifyScript(input.ref, input.selector, Boolean(input.clear)), signal)

        if (!focusResult || focusResult.status === 'not_found') {
          return this.buildToolError(
            'type',
            `Element not found (${input.ref ? `ref="${input.ref}"` : `selector="${input.selector}"`}). Run snapshot first.`,
          )
        }
        if (focusResult.status === 'sensitive_target' || focusResult.status === 'sensitive_active') {
          return this.buildToolError(
            'type',
            'Refused to fill password/sensitive credential field. Call `handoff` so the user can enter credentials directly.',
          )
        }
        if (focusResult.status !== 'ok') {
          return this.buildToolError(
            'type',
            `Refused to type because focus could not be verified on the intended non-sensitive element (${String(focusResult.status ?? 'unknown')}). Use \`snapshot\` or \`handoff\`.`,
          )
        }
        // Double-check descriptor on the Node side too
        const nodeCheck = isSensitiveCredentialDescriptor(focusResult.descriptor ?? {})
        if (nodeCheck.sensitive) {
          return this.buildToolError(
            'type',
            nodeCheck.reason ??
              'Refused to fill password/sensitive credential field. Call `handoff` so the user can enter credentials directly.',
          )
        }

        if (input.text.length > 0) {
          await client.send('Input.insertText', { text: input.text }, { sessionId: sid, signal })
        }
        await this.captureAndBroadcastSingleFrame()
        return this.buildToolOk(
          'type',
          `Typed ${String(input.text.length)} character(s) into ${input.ref ?? input.selector}.`,
        )
      }

      case 'press': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('press', blocked)
        const key = input.key?.trim() ?? ''
        if (!key) return this.buildToolError('press', 'press requires non-empty "key" (e.g. "Enter", "Escape").')
        // Verify deep active element (across Shadow DOM) is NOT a sensitive credential field!
        const activeCheck = await this.evaluateJson<{
          sensitive: boolean
          descriptor?: SensitiveFieldDescriptor
        }>(sid, buildDeepActiveSensitiveCheckScript(), signal)
        if (
          !activeCheck ||
          typeof activeCheck.sensitive !== 'boolean' ||
          activeCheck.sensitive ||
          isSensitiveCredentialDescriptor(activeCheck.descriptor ?? {}).sensitive
        ) {
          return this.buildToolError(
            'press',
            'Refused to send keystrokes while a password/sensitive credential field is focused or focus state could not be verified. Use `handoff` for human entry.',
          )
        }
        await this.dispatchKeySpec(sid, key, signal)
        await sleepAbortable(100, signal).catch(() => undefined)
        await this.refreshActivePageMeta()
        await this.captureAndBroadcastSingleFrame()
        this.emitSnapshot()
        return this.buildToolOk('press', `Pressed key "${key}".`)
      }

      case 'scroll': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('scroll', blocked)
        const dir = input.direction ?? 'down'
        const amount = Math.max(50, Math.min(5000, Math.floor(input.amount ?? 500)))
        const deltaX = dir === 'right' ? amount : dir === 'left' ? -amount : 0
        const deltaY = dir === 'down' ? amount : dir === 'up' ? -amount : 0
        await client.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseWheel', x: 400, y: 400, deltaX, deltaY },
          { sessionId: sid, signal },
        )
        await this.captureAndBroadcastSingleFrame()
        return this.buildToolOk('scroll', `Scrolled ${dir} by ${String(amount)}px.`)
      }

      case 'wait': {
        const ms = Math.max(0, Math.min(15_000, Math.floor(input.ms ?? 1000)))
        await sleepAbortable(ms, signal)
        await this.refreshActivePageMeta()
        return this.buildToolOk('wait', `Waited ${String(ms)}ms on "${this.currentTitle || this.currentUrl}".`)
      }

      case 'tabs': {
        const op = input.tabOp ?? 'list'
        if (op === 'new') {
          const rawUrl = input.url?.trim() || 'about:blank'
          const check = validateNavigationUrl(rawUrl, {
            blockedLocalPorts: this.getBlockedLocalPorts(),
          })
          if (!check.ok) return this.buildToolError('tabs', check.reason)
          const createdId = await this.createAndActivateTab(check.normalizedUrl)
          this.sessionTargets.set(sessionKey, createdId)
          return {
            ...this.buildToolOk('tabs', `Opened tab ${createdId} (${check.normalizedUrl}).`),
            tabs: [...this.tabs],
          }
        }
        if (op === 'select') {
          if (!input.tabId) return this.buildToolError('tabs', 'tabs(select) requires "tabId".')
          await this.selectTabInternal(input.tabId)
          this.sessionTargets.set(sessionKey, input.tabId)
          return {
            ...this.buildToolOk('tabs', `Switched to tab ${input.tabId}.`),
            tabs: [...this.tabs],
          }
        }
        if (op === 'close') {
          const targetId = input.tabId || this.activeTargetId
          if (!targetId) return this.buildToolError('tabs', 'No tab to close.')
          await this.closeTabInternal(targetId)
          return {
            ...this.buildToolOk('tabs', `Closed tab ${targetId}.`),
            tabs: [...this.tabs],
          }
        }
        await this.refreshTabsList()
        return {
          ...this.buildToolOk('tabs', `Listed ${String(this.tabs.length)} open tab(s).`),
          tabs: [...this.tabs],
        }
      }

      case 'screenshot': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('screenshot', blocked)
        const shot = await client.send<{ data?: string }>(
          'Page.captureScreenshot',
          {
            format: 'jpeg',
            quality: 75,
            ...(input.fullPage ? { captureBeyondViewport: true } : {}),
          },
          { sessionId: sid, signal },
        )
        const base64 = typeof shot.data === 'string' ? shot.data : ''
        if (!base64) return this.buildToolError('screenshot', 'Page.captureScreenshot returned empty data.')
        const buf = Buffer.from(base64, 'base64')
        const screenshotPath = this.saveScreenshotToDisk(buf)
        const vp = clampViewport(this.getConfig())
        this.emitFrame({
          seq: 0,
          mime: 'image/jpeg',
          data: base64,
          width: vp.width,
          height: vp.height,
          ts: this.now(),
        })
        return {
          ...this.buildToolOk(
            'screenshot',
            `Captured JPEG screenshot (${String(buf.byteLength)} bytes) saved to ${screenshotPath}.`,
          ),
          screenshotPath,
          screenshotMime: 'image/jpeg',
          screenshotBytes: buf.byteLength,
        }
      }

      case 'eval': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('eval', blocked)
        const script = input.script?.trim() ?? ''
        if (!script) return this.buildToolError('eval', 'eval requires non-empty "script".')
        if (hasBlockedPasswordEvalPattern(script)) {
          return this.buildToolError(
            'eval',
            'Refused to execute script that directly reads password input values. Password fields are protected.',
          )
        }
        // Pre-flight check: hard-refuse eval on pages containing a non-empty password input (including Shadow DOM & iframes)
        const hasFilledPassword = await this.evaluateJson<boolean>(
          sid,
          buildPageHasNonEmptyPasswordExpression(),
          signal,
        )
        if (typeof hasFilledPassword !== 'boolean' || hasFilledPassword) {
          return this.buildToolError(
            'eval',
            'Refused to run eval while a password field on the page contains a value (or page password state could not be verified). Use `handoff` or navigate away from credential pages first.',
          )
        }
        const safeExpr = buildSafeEvalExpression(script)
        const wrapped = await this.evaluateJson<{ value: unknown; passwordReadMasked?: boolean }>(
          sid,
          safeExpr,
          signal,
        )
        await this.refreshActivePageMeta().catch(() => undefined)
        const maskedNote = wrapped?.passwordReadMasked
          ? ' (password input value read was masked as [protected])'
          : ''
        return {
          ...this.buildToolOk('eval', `Evaluated script on "${this.currentTitle || this.currentUrl}"${maskedNote}.`),
          evalResult: wrapped?.value,
        }
      }

      case 'upload': {
        const blocked = await this.assertLiveActiveUrlSafe(sid, signal)
        if (blocked) return this.buildToolError('upload', blocked)
        if (this.mode === 'remote_cdp') {
          return this.buildToolError(
            'upload',
            'Local file upload is blocked in remote_cdp mode because the remote browser cannot safely access local workspace files.',
          )
        }
        if (!input.ref && !input.selector) {
          return this.buildToolError('upload', 'upload requires "ref" or CSS "selector" pointing to a file input.')
        }
        const files = Array.isArray(input.files)
          ? input.files.map(f => f.trim()).filter(Boolean)
          : []
        if (files.length === 0) {
          return this.buildToolError('upload', 'upload requires non-empty "files" path array.')
        }
        const workspaceRoot = (execContext?.workspaceRoot ?? execContext?.workingDirectory ?? '').trim()
        const baseWorkingDir = (execContext?.workingDirectory ?? workspaceRoot).trim()
        if (!workspaceRoot || !baseWorkingDir) {
          return this.buildToolError(
            'upload',
            'upload refused: no active workspace directory is available to confine file paths.',
          )
        }
        const resolvedFiles: string[] = []
        for (const f of files) {
          const candidatePath = execContext?.resolveReadableFile
            ? await execContext.resolveReadableFile(f)
            : resolve(baseWorkingDir, f)
          const confined = resolveConfinedWorkspaceFile(candidatePath, workspaceRoot)
          if (!confined.ok) {
            return this.buildToolError('upload', confined.reason)
          }
          resolvedFiles.push(confined.realPath)
        }
        const cssSelector = input.ref
          ? `[data-apsis-ref="${input.ref.replace(/"/g, '\\"')}"]`
          : input.selector!
        const doc = await client.send<{ root?: { nodeId?: number } }>(
          'DOM.getDocument',
          { depth: 1 },
          { sessionId: sid, signal },
        )
        const rootNodeId = doc.root?.nodeId
        if (typeof rootNodeId !== 'number') {
          return this.buildToolError('upload', 'DOM.getDocument did not return root nodeId.')
        }
        const q = await client.send<{ nodeId?: number }>(
          'DOM.querySelector',
          { nodeId: rootNodeId, selector: cssSelector },
          { sessionId: sid, signal },
        )
        if (typeof q.nodeId !== 'number' || q.nodeId === 0) {
          return this.buildToolError('upload', `File input element not found (${cssSelector}).`)
        }
        await client.send(
          'DOM.setFileInputFiles',
          { nodeId: q.nodeId, files: resolvedFiles },
          { sessionId: sid, signal },
        )
        return this.buildToolOk('upload', `Attached ${String(resolvedFiles.length)} workspace file(s) to ${cssSelector}.`)
      }

      case 'downloads': {
        const meta = this.getBoundTargetMeta(sessionKey)
        const downloads = boundTargetId ? client.getDownloads(50, { targetId: boundTargetId }) : []
        return {
          ...this.buildToolOk('downloads', `Returned ${String(downloads.length)} download record(s).`, meta),
          downloads,
        }
      }

      case 'console': {
        const meta = this.getBoundTargetMeta(sessionKey)
        const consoleEntries = boundTargetId ? client.getConsoleLogs(50, { targetId: boundTargetId }) : []
        return {
          ...this.buildToolOk('console', `Returned ${String(consoleEntries.length)} console entry(ies).`, meta),
          console: consoleEntries,
        }
      }

      case 'network': {
        const meta = this.getBoundTargetMeta(sessionKey)
        const networkEntries = boundTargetId ? client.getNetworkLogs(50, { targetId: boundTargetId }) : []
        return {
          ...this.buildToolOk('network', `Returned ${String(networkEntries.length)} network entry(ies).`, meta),
          network: networkEntries,
        }
      }

      default:
        return this.buildToolError(input.action, `Unsupported browser action "${String(input.action)}".`)
    }
  }

  private buildToolOk(
    action: BrowserToolAction,
    summary: string,
    metaOverride?: { readonly url: string; readonly title: string },
  ): BrowserToolResult {
    return {
      ok: true,
      action,
      url: metaOverride ? metaOverride.url : this.currentUrl,
      title: metaOverride ? metaOverride.title : this.currentTitle,
      tabCount: this.tabs.length,
      mode: this.mode,
      summary,
    }
  }

  private buildToolError(
    action: BrowserToolAction,
    error: string,
    metaOverride?: { readonly url: string; readonly title: string },
  ): BrowserToolResult {
    const safeError = this.formatSafeError(error)
    return {
      ok: false,
      action,
      url: metaOverride ? metaOverride.url : this.currentUrl,
      title: metaOverride ? metaOverride.title : this.currentTitle,
      tabCount: this.tabs.length,
      mode: this.mode,
      summary: safeError,
      error: safeError,
    }
  }
}
