import { escapeInlineScriptContent } from './sandbox-builder.js'
import type { ArtifactKind, ArtifactRuntimeBundle, ArtifactRuntimeName } from './types.js'

const ARTIFACT_RUNTIMES_PATH_PREFIX = '/apsis-artifact-runtimes/'
const MERMAID_PREFLIGHT_TIMEOUT_MS = 10_000

const MERMAID_OFFSCREEN_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' blob:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

export interface MermaidApiLike {
  initialize(config: Record<string, unknown>): void
  parse?(text: string, parseOptions?: Record<string, unknown>): Promise<unknown> | unknown
  render(
    id: string,
    text: string,
    svgContainingElement?: Element,
  ): Promise<{ readonly svg: string } | string> | { readonly svg: string } | string
}

export interface MermaidPreflightSuccess {
  readonly ok: true
  readonly svg: string
}

export interface MermaidPreflightFailure {
  readonly ok: false
  readonly error: string
}

export type MermaidPreflightResult = MermaidPreflightSuccess | MermaidPreflightFailure

export interface MermaidPreflightOptions {
  readonly theme?: 'dark' | 'default'
  /** Optional mock Mermaid API for unit tests without a browser iframe engine. */
  readonly mermaidApi?: MermaidApiLike
  readonly fetchImpl?: typeof fetch
  readonly doc?: Document
  readonly timeoutMs?: number
}

const runtimeTextCache = new Map<string, Promise<string>>()
let mermaidRenderSeq = 0

/**
 * Resolve `/apsis-artifact-runtimes/<filename>` against `document.baseURI` so both
 * Web (`http://127.0.0.1:PORT/...`) and Electron (`dsh-app://app/...`) load reliably.
 */
export function resolveArtifactRuntimeUrl(filename: ArtifactRuntimeName, baseUri?: string): string {
  const effectiveBase =
    baseUri ??
    (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI
      ? document.baseURI
      : typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : 'http://127.0.0.1/')
  try {
    return new URL(`${ARTIFACT_RUNTIMES_PATH_PREFIX}${filename}`, effectiveBase).toString()
  } catch {
    return `${ARTIFACT_RUNTIMES_PATH_PREFIX}${filename}`
  }
}

/** Lazy-fetch and cache an offline artifact runtime script text from the Host. */
export function loadArtifactRuntimeText(
  filename: ArtifactRuntimeName,
  fetchImpl?: typeof fetch,
  baseUri?: string,
): Promise<string> {
  const url = resolveArtifactRuntimeUrl(filename, baseUri)
  const existing = !fetchImpl ? runtimeTextCache.get(url) : undefined
  if (existing) return existing

  const doFetch = fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!doFetch) {
    return Promise.reject(new Error(`Unable to fetch ${filename}: fetch API unavailable`))
  }

  const pending = (async (): Promise<string> => {
    const res = await doFetch(url, { credentials: 'same-origin' })
    if (!res.ok) {
      throw new Error(`HTTP ${String(res.status)} while loading ${filename}`)
    }
    const text = await res.text()
    if (!text || text.trim().length === 0) {
      throw new Error(`Empty runtime payload for ${filename}`)
    }
    return text
  })()

  if (!fetchImpl) {
    runtimeTextCache.set(url, pending)
    pending.catch(() => {
      if (runtimeTextCache.get(url) === pending) {
        runtimeTextCache.delete(url)
      }
    })
  }
  return pending
}

/** Load only the offline runtimes required by a specific artifact kind (lazy, cached). */
export async function loadArtifactRuntimesForKind(
  kind: ArtifactKind,
  fetchImpl?: typeof fetch,
  baseUri?: string,
): Promise<ArtifactRuntimeBundle> {
  if (kind === 'mermaid') {
    const mermaid = await loadArtifactRuntimeText('mermaid.min.js', fetchImpl, baseUri)
    return { mermaid }
  }
  if (kind === 'react') {
    const [react, reactDom, sucrase] = await Promise.all([
      loadArtifactRuntimeText('react.production.min.js', fetchImpl, baseUri),
      loadArtifactRuntimeText('react-dom.production.min.js', fetchImpl, baseUri),
      loadArtifactRuntimeText('sucrase.min.js', fetchImpl, baseUri),
    ])
    return { react, reactDom, sucrase }
  }
  return {}
}

function isMermaidErrorSvg(svg: string): boolean {
  const lower = svg.toLowerCase()
  if (!lower.includes('<svg')) return true
  if (lower.includes('syntax error in text') || lower.includes('class="error-icon"')) return true
  return false
}

const SVG_EXTERNAL_ATTR_RE =
  /\s(?:xlink:href|href|src)\s*=\s*(?:"\s*(?:https?:|\/\/|javascript:|vbscript:)[^"]*"|'\s*(?:https?:|\/\/|javascript:|vbscript:)[^']*')/gi
const SVG_EXTERNAL_URL_FUNC_RE =
  /url\(\s*(?:"\s*(?:https?:|\/\/)[^"]*"|'\s*(?:https?:|\/\/)[^']*'|(?:\s*(?:https?:|\/\/)[^)]*))\s*\)/gi
const SVG_SCRIPT_TAG_RE = /<script\b[^>]*>[\s\S]*?<\/script>/gi
const SVG_INLINE_EVENT_RE = /\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi

/**
 * Strip any external network URLs (`http:`, `https:`, `//`), `javascript:` / `vbscript:` links,
 * `<script>` tags, and inline `on*` handlers from rendered Mermaid SVG before mounting inline
 * in the host document — while preserving internal `#id` marker references (`url(#...)`, `href="#..."`).
 */
export function sanitizeMermaidSvgForHost(svg: string): string {
  return svg
    .replace(SVG_SCRIPT_TAG_RE, '')
    .replace(SVG_INLINE_EVENT_RE, '')
    .replace(SVG_EXTERNAL_ATTR_RE, '')
    .replace(SVG_EXTERNAL_URL_FUNC_RE, 'none')
}

/** Build the strict-offline isolated iframe `srcDoc` used for offscreen Mermaid preflight rendering. */
export function buildMermaidPreflightIframeSrcDoc(input: {
  readonly code: string
  readonly theme: 'dark' | 'default'
  readonly renderId: string
  readonly token: string
  readonly mermaidRuntime: string
}): string {
  const safeRuntime = escapeInlineScriptContent(input.mermaidRuntime)
  const serializedCode = escapeInlineScriptContent(JSON.stringify(input.code))
  const serializedTheme = escapeInlineScriptContent(JSON.stringify(input.theme))
  const serializedRenderId = escapeInlineScriptContent(JSON.stringify(input.renderId))
  const serializedToken = escapeInlineScriptContent(JSON.stringify(input.token))

  return [
    '<!DOCTYPE html>',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${MERMAID_OFFSCREEN_CSP}">`,
    '</head>',
    '<body>',
    '<div id="stage"></div>',
    `<script>${safeRuntime}</script>`,
    '<script>',
    '(async function(){',
    `  var token = ${serializedToken};`,
    `  var code = ${serializedCode};`,
    `  var theme = ${serializedTheme};`,
    `  var renderId = ${serializedRenderId};`,
    '  function reply(payload) {',
    '    try { window.parent.postMessage(Object.assign({ __apsisMermaidPreflight: true, token: token }, payload), "*"); } catch (_) {}',
    '  }',
    '  try {',
    '    if (!window.mermaid || typeof window.mermaid.render !== "function") {',
    '      reply({ ok: false, error: "Offline Mermaid runtime unavailable" });',
    '      return;',
    '    }',
    '    window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: theme });',
    '    if (typeof window.mermaid.parse === "function") {',
    '      var parsed = await window.mermaid.parse(code, { suppressErrors: false });',
    '      if (parsed === false) { reply({ ok: false, error: "Mermaid syntax parse returned false" }); return; }',
    '    }',
    '    var stage = document.getElementById("stage");',
    '    var rendered = await window.mermaid.render(renderId, code, stage);',
    '    var svg = typeof rendered === "string" ? rendered : (rendered && rendered.svg ? rendered.svg : "");',
    '    reply({ ok: true, svg: svg });',
    '  } catch (err) {',
    '    reply({ ok: false, error: err && err.message ? err.message : String(err) });',
    '  }',
    '})();',
    '</script>',
    '</body>',
  ].join('\n')
}

async function preflightWithInjectedApi(
  code: string,
  api: MermaidApiLike,
  theme: 'dark' | 'default',
  renderId: string,
  targetDoc?: Document,
): Promise<MermaidPreflightResult> {
  try {
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme,
    })
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Mermaid initialization failed',
    }
  }

  if (typeof api.parse === 'function') {
    try {
      const parsed = await api.parse(code, { suppressErrors: false })
      if (parsed === false) {
        return { ok: false, error: 'Mermaid syntax parse returned false' }
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Mermaid syntax error',
      }
    }
  }

  try {
    const rendered = await api.render(renderId, code)
    const rawSvg = typeof rendered === 'string' ? rendered : rendered?.svg ?? ''
    if (isMermaidErrorSvg(rawSvg)) {
      return { ok: false, error: 'Mermaid returned an error diagram' }
    }
    return { ok: true, svg: sanitizeMermaidSvgForHost(rawSvg) }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Mermaid render failed',
    }
  } finally {
    if (targetDoc) {
      targetDoc.getElementById(renderId)?.remove()
      targetDoc.getElementById(`d${renderId}`)?.remove()
    }
  }
}

/**
 * Preflight-render a Mermaid diagram inside an **offscreen isolated `<iframe sandbox="allow-scripts">`
 * with strict offline CSP** (never executing Mermaid in host `document.body` and never allowing
 * outbound `new Image().src` network requests from the host page), then sanitize the returned SVG.
 * Unit tests may pass `options.mermaidApi` to bypass real browser iframe execution.
 */
export async function preflightRenderMermaid(
  code: string,
  options: MermaidPreflightOptions = {},
): Promise<MermaidPreflightResult> {
  const trimmed = code.trim()
  if (!trimmed) {
    return { ok: false, error: 'Empty Mermaid diagram' }
  }

  const theme = options.theme ?? 'dark'
  mermaidRenderSeq += 1
  const renderId = `apsis-mmd-${String(mermaidRenderSeq)}`
  const targetDoc = options.doc ?? (typeof document !== 'undefined' ? document : undefined)

  if (options.mermaidApi) {
    return preflightWithInjectedApi(trimmed, options.mermaidApi, theme, renderId, targetDoc)
  }

  const hostWin =
    targetDoc?.defaultView ?? (typeof window !== 'undefined' ? window : undefined)
  if (!targetDoc || !targetDoc.body || !hostWin || typeof hostWin.addEventListener !== 'function') {
    return { ok: false, error: 'Isolated iframe environment unavailable for Mermaid preflight' }
  }

  let mermaidRuntime: string
  try {
    mermaidRuntime = await loadArtifactRuntimeText('mermaid.min.js', options.fetchImpl, targetDoc.baseURI)
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to load offline Mermaid runtime',
    }
  }

  const token = `mmd-${String(mermaidRenderSeq)}-${Math.random().toString(36).slice(2, 10)}`
  const srcDoc = buildMermaidPreflightIframeSrcDoc({
    code: trimmed,
    theme,
    renderId,
    token,
    mermaidRuntime,
  })

  const iframe = targetDoc.createElement('iframe')
  iframe.setAttribute('sandbox', 'allow-scripts')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.setAttribute('tabindex', '-1')
  iframe.setAttribute('data-apsis-mermaid-preflight-frame', renderId)
  iframe.style.position = 'fixed'
  iframe.style.visibility = 'hidden'
  iframe.style.pointerEvents = 'none'
  iframe.style.opacity = '0'
  iframe.style.top = '0px'
  iframe.style.left = '0px'
  iframe.style.width = '768px'
  iframe.style.height = '300px'
  iframe.style.border = '0'

  const timeoutMs = options.timeoutMs ?? MERMAID_PREFLIGHT_TIMEOUT_MS

  return new Promise<MermaidPreflightResult>((resolveResult) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (result: MermaidPreflightResult): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      hostWin.removeEventListener('message', onMessage)
      iframe.remove()
      resolveResult(result)
    }

    const onMessage = (event: MessageEvent): void => {
      if (iframe.contentWindow && event.source !== iframe.contentWindow) return
      const data = event.data as
        | { readonly __apsisMermaidPreflight?: boolean; readonly token?: string; readonly ok?: boolean; readonly svg?: string; readonly error?: string }
        | null
        | undefined
      if (!data || data.__apsisMermaidPreflight !== true || data.token !== token) return
      if (data.ok === true && typeof data.svg === 'string' && !isMermaidErrorSvg(data.svg)) {
        finish({ ok: true, svg: sanitizeMermaidSvgForHost(data.svg) })
      } else {
        finish({
          ok: false,
          error: typeof data.error === 'string' && data.error ? data.error : 'Mermaid render failed',
        })
      }
    }

    hostWin.addEventListener('message', onMessage)
    timer = setTimeout(() => {
      finish({ ok: false, error: 'Mermaid preflight timed out' })
    }, timeoutMs)

    iframe.srcdoc = srcDoc
    targetDoc.body.appendChild(iframe)
  })
}

/** Clear module caches (used in unit tests for isolation). */
export function resetArtifactRuntimeLoaderForTests(): void {
  runtimeTextCache.clear()
}
