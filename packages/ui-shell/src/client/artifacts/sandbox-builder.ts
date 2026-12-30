import { defaultTreeAdapter, parse } from 'parse5'
import { escapeHtml, renderMarkdownToSafeHtml } from './markdown-lite.js'
import type { ArtifactKind, ArtifactRuntimeBundle, ArtifactThemePalette } from './types.js'

const SCRIPT_CLOSE_RE = /<\/(script)/gi
const HTML_COMMENT_OPEN_RE = /<!--/g
const LEADING_BOM_WS_RE = /^\uFEFF?\s*/
const LEADING_DOCTYPE_RE = /^<!doctype\b[^>]*>\s*/i
const FULL_DOC_HINT_RE = /(?:^<!doctype\b|<html\b|<head\b)/i

/**
 * Safely escape embedded script content so user code or vendored runtimes can never
 * prematurely close a `<script>` tag or trigger HTML comment parsing quirks.
 */
export function escapeInlineScriptContent(scriptSource: string): string {
  return scriptSource
    .replace(SCRIPT_CLOSE_RE, '<\\/$1')
    .replace(HTML_COMMENT_OPEN_RE, '<\\!--')
}

/**
 * Build the sandbox iframe Content-Security-Policy header value.
 * - Default (`allowExternal === false`): strictly offline (`default-src 'none'`, no network!).
 * - Opt-in (`allowExternal === true`): permits `https:` assets ONLY; local loopback
 *   (`http://127.0.0.1`, `http://localhost`), `dsh-app:`, `file:`, and nested iframes remain blocked.
 * - Never enables `unsafe-eval`: compiled React/JSX executes via `blob:` `<script>` elements.
 */
export function buildArtifactCsp(allowExternal: boolean): string {
  if (allowExternal) {
    return [
      "default-src 'none'",
      "script-src 'unsafe-inline' blob: https:",
      "style-src 'unsafe-inline' blob: https:",
      'img-src data: blob: https:',
      'font-src data: blob: https:',
      'media-src data: blob: https:',
      'connect-src https:',
      "frame-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ].join('; ')
  }
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' blob:",
    "style-src 'unsafe-inline' blob:",
    'img-src data: blob:',
    'font-src data: blob:',
    'media-src data: blob:',
    "connect-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ')
}

const FALLBACK_SYSTEM_PALETTE: ArtifactThemePalette = Object.freeze({
  canvas: 'Canvas',
  surface1: 'Canvas',
  surface2: 'Canvas',
  text: 'CanvasText',
  textDim: 'CanvasText',
  textMuted: 'GrayText',
  line1: 'ButtonBorder',
  line2: 'ButtonBorder',
  warm: 'LinkText',
  link: 'LinkText',
  danger: 'MarkText',
  fontSans: 'system-ui, -apple-system, sans-serif',
  fontMono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
})

/**
 * Read active computed Apsis CSS custom properties from the live host DOM so sandboxed
 * previews automatically match whichever of the 10 Apsis themes is currently active.
 */
export function readActiveApsisThemePalette(doc?: Document): ArtifactThemePalette {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined)
  if (!targetDoc || typeof getComputedStyle !== 'function') {
    return FALLBACK_SYSTEM_PALETTE
  }
  const probe =
    targetDoc.querySelector('[data-apsis-root-shell]') ??
    targetDoc.querySelector('[data-apsis-theme]') ??
    targetDoc.documentElement
  if (!probe) return FALLBACK_SYSTEM_PALETTE

  const cs = getComputedStyle(probe)
  const readVar = (name: string, fallback: string): string => {
    const val = cs.getPropertyValue(name).trim()
    return val.length > 0 ? val : fallback
  }

  return {
    canvas: readVar('--apsis-canvas', FALLBACK_SYSTEM_PALETTE.canvas),
    surface1: readVar('--apsis-surface-1', FALLBACK_SYSTEM_PALETTE.surface1),
    surface2: readVar('--apsis-surface-2', FALLBACK_SYSTEM_PALETTE.surface2),
    text: readVar('--apsis-text', FALLBACK_SYSTEM_PALETTE.text),
    textDim: readVar('--apsis-text-dim', FALLBACK_SYSTEM_PALETTE.textDim),
    textMuted: readVar('--apsis-text-muted', FALLBACK_SYSTEM_PALETTE.textMuted),
    line1: readVar('--apsis-line-1', FALLBACK_SYSTEM_PALETTE.line1),
    line2: readVar('--apsis-line-2', FALLBACK_SYSTEM_PALETTE.line2),
    warm: readVar('--apsis-warm', FALLBACK_SYSTEM_PALETTE.warm),
    link: readVar('--apsis-link', FALLBACK_SYSTEM_PALETTE.link),
    danger: readVar('--apsis-danger', FALLBACK_SYSTEM_PALETTE.danger),
    fontSans: readVar('--apsis-font-sans', FALLBACK_SYSTEM_PALETTE.fontSans),
    fontMono: readVar('--apsis-font-mono', FALLBACK_SYSTEM_PALETTE.fontMono),
  }
}

function buildThemeBaseStyle(palette: ArtifactThemePalette, lightBackdrop = false): string {
  return [
    ':root{',
    lightBackdrop ? 'color-scheme:light;' : 'color-scheme:dark;',
    `--bg:${lightBackdrop ? 'Canvas' : palette.canvas};`,
    `--s1:${lightBackdrop ? 'Canvas' : palette.surface1};`,
    `--s2:${lightBackdrop ? 'Canvas' : palette.surface2};`,
    `--fg:${lightBackdrop ? 'CanvasText' : palette.text};`,
    `--fg-dim:${lightBackdrop ? 'CanvasText' : palette.textDim};`,
    `--fg-muted:${lightBackdrop ? 'GrayText' : palette.textMuted};`,
    `--line1:${lightBackdrop ? 'ButtonBorder' : palette.line1};`,
    `--line2:${lightBackdrop ? 'ButtonBorder' : palette.line2};`,
    `--warm:${palette.warm};`,
    `--link:${palette.link};`,
    `--danger:${palette.danger};`,
    `--sans:${palette.fontSans};`,
    `--mono:${palette.fontMono};`,
    '}',
    '*,*::before,*::after{box-sizing:border-box;}',
    'html,body{margin:0;padding:0;min-height:100%;background:var(--bg);color:var(--fg);font-family:var(--sans);line-height:1.6;-webkit-font-smoothing:antialiased;}',
    '.apsis-error-box{margin:1rem;padding:1rem;border:1px solid var(--danger);border-radius:8px;background:var(--s2);color:var(--fg);font-family:var(--mono);font-size:0.85rem;white-space:pre-wrap;word-break:break-word;}',
    '.apsis-error-title{font-weight:700;margin-bottom:0.5rem;color:var(--danger);font-family:var(--sans);}',
  ].join('\n')
}

/**
 * Remove only actual navigation start tags. Offsets from a non-executing HTML
 * parser keep script comparisons, raw text, comments and quoted attributes intact.
 * Never reserialize user markup or attach it to the host document.
 */
function stripNavigationTags(source: string): string {
  if (!/<base(?=[\s/>])|http-equiv/i.test(source)) return source

  const parts: string[] = []
  let cursor = 0
  parse(source, {
    sourceCodeLocationInfo: true,
    treeAdapter: {
      ...defaultTreeAdapter,
      setNodeSourceCodeLocation(node, location) {
        defaultTreeAdapter.setNodeSourceCodeLocation(node, location)
        const tag = location?.startTag
        if (!tag || !defaultTreeAdapter.isElementNode(node)) return
        const refresh =
          node.tagName === 'meta' &&
          node.attrs.some(a => a.name === 'http-equiv' && a.value.trim().toLowerCase() === 'refresh')
        if (node.tagName !== 'base' && !refresh) return
        parts.push(source.slice(cursor, tag.startOffset))
        cursor = tag.endOffset
      },
    },
  })
  if (cursor === 0) return source
  parts.push(source.slice(cursor))
  return parts.join('')
}

/**
 * Emit HTML with `<meta http-equiv="Content-Security-Policy">` strictly at byte 0 right after
 * `<!DOCTYPE html>` — BEFORE any artifact bytes, HTML comments (`<!-- <head> -->`), or early
 * `<img>`/`<link>` tags — so HTML5 parsers & preload scanners enforce CSP prior to every byte.
 */
function buildHtmlSandboxDoc(
  code: string,
  title: string,
  cspMeta: string,
  palette: ArtifactThemePalette,
  lightBackdrop = false,
): string {
  const sanitized = stripNavigationTags(code)
  let remainder = sanitized.replace(LEADING_BOM_WS_RE, '')
  while (LEADING_DOCTYPE_RE.test(remainder)) {
    remainder = remainder.replace(LEADING_DOCTYPE_RE, '')
  }

  const isFullDoc = FULL_DOC_HINT_RE.test(sanitized)
  if (!isFullDoc) {
    return [
      '<!DOCTYPE html>',
      '<head>',
      '<meta charset="utf-8">',
      cspMeta,
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>${escapeHtml(title)}</title>`,
      `<style>${buildThemeBaseStyle(palette, lightBackdrop)}\nbody{padding:16px;}</style>`,
      '</head>',
      '<body>',
      remainder,
      '</body>',
    ].join('\n')
  }

  // Always place CSP meta strictly ahead of every byte of artifact markup.
  // When Light canvas backdrop is toggled on, inject a zero-specificity `:where(:root)` light
  // default before author styles so transparent full HTML docs switch to light while even bare
  // author `html`/`body` background rules win with higher specificity (`R2-13`).
  const fullDocBackdropStyle = lightBackdrop
    ? '<style data-apsis-backdrop="light">:where(:root){color-scheme:light;background:#ffffff;}</style>'
    : ''
  return `<!DOCTYPE html><meta charset="utf-8">${cspMeta}${fullDocBackdropStyle}\n${remainder}`
}

function buildSvgSandboxDoc(
  code: string,
  title: string,
  cspMeta: string,
  palette: ArtifactThemePalette,
  lightBackdrop = false,
): string {
  const sanitizedSvg = stripNavigationTags(code)
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    cspMeta,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    buildThemeBaseStyle(palette, lightBackdrop),
    'html,body{height:100%;display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto;}',
    '.apsis-svg-stage{display:flex;align-items:center;justify-content:center;max-width:100%;max-height:100%;}',
    '.apsis-svg-stage svg{max-width:100%;height:auto;display:block;}',
    '</style>',
    '</head>',
    '<body>',
    `<div class="apsis-svg-stage">${sanitizedSvg}</div>`,
    '</body>',
    '</html>',
  ].join('\n')
}

function buildMarkdownSandboxDoc(
  code: string,
  title: string,
  cspMeta: string,
  palette: ArtifactThemePalette,
  lightBackdrop = false,
): string {
  const bodyHtml = renderMarkdownToSafeHtml(code)
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    cspMeta,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    buildThemeBaseStyle(palette, lightBackdrop),
    'body{padding:1.5rem 1.75rem;max-width:48rem;margin:0 auto;}',
    'h1,h2,h3,h4,h5,h6{color:var(--fg);line-height:1.35;margin:1.3em 0 0.55em;}',
    'h1{font-size:1.5rem;border-bottom:1px solid var(--line1);padding-bottom:0.35rem;}',
    'h2{font-size:1.25rem;}',
    'h3{font-size:1.08rem;}',
    'p,ul,ol,blockquote,table,pre{margin:0.75rem 0;}',
    'a{color:var(--link);text-decoration:underline;}',
    'code{font-family:var(--mono);font-size:0.88em;background:var(--s2);padding:0.12em 0.36em;border-radius:0.25rem;}',
    'pre{background:var(--s1);border:1px solid var(--line1);border-radius:8px;padding:0.85rem 1rem;overflow:auto;}',
    'pre code{background:transparent;padding:0;font-size:0.85rem;}',
    '.apsis-frontmatter{background:var(--s1);border:1px solid var(--line2);font-size:0.82rem;color:var(--fg-dim);}',
    'blockquote{border-left:2px solid var(--line2);padding:0.2rem 0 0.2rem 1rem;color:var(--fg-dim);}',
    'hr{border:0;border-top:1px solid var(--line1);margin:1.25rem 0;}',
    'table{width:100%;border-collapse:collapse;font-size:0.9rem;}',
    'th,td{border:1px solid var(--line1);padding:0.45rem 0.7rem;text-align:left;}',
    'th{background:var(--s1);font-weight:600;}',
    'img{max-width:100%;height:auto;border-radius:8px;}',
    '</style>',
    '</head>',
    '<body>',
    `<article class="apsis-md-doc">${bodyHtml}</article>`,
    '</body>',
    '</html>',
  ].join('\n')
}

function buildMermaidSandboxDoc(
  code: string,
  title: string,
  cspMeta: string,
  palette: ArtifactThemePalette,
  mermaidRuntime?: string,
  lightBackdrop = false,
): string {
  const safeRuntime = mermaidRuntime ? escapeInlineScriptContent(mermaidRuntime) : ''
  const serializedCode = escapeInlineScriptContent(JSON.stringify(code))
  const mermaidTheme = lightBackdrop ? 'default' : 'dark'
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    cspMeta,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    buildThemeBaseStyle(palette, lightBackdrop),
    'html,body{height:100%;display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto;}',
    '#apsis-mermaid-root{width:100%;display:flex;align-items:center;justify-content:center;}',
    '#apsis-mermaid-root svg{max-width:100%;height:auto;display:block;}',
    '</style>',
    '</head>',
    '<body>',
    '<div id="apsis-mermaid-root"></div>',
    safeRuntime ? `<script>${safeRuntime}</script>` : '',
    '<script>',
    '(async function(){',
    '  var root = document.getElementById("apsis-mermaid-root");',
    `  var source = ${serializedCode};`,
    '  function showError(msg) {',
    '    root.textContent = "";',
    '    var box = document.createElement("div");',
    '    box.className = "apsis-error-box";',
    '    var head = document.createElement("div");',
    '    head.className = "apsis-error-title";',
    '    head.textContent = "Mermaid render error";',
    '    var body = document.createElement("div");',
    '    body.textContent = String(msg || "Invalid Mermaid syntax");',
    '    box.appendChild(head);',
    '    box.appendChild(body);',
    '    root.appendChild(box);',
    '  }',
    '  try {',
    '    if (!window.mermaid || typeof window.mermaid.render !== "function") {',
    '      showError("Offline Mermaid runtime is not loaded.");',
    '      return;',
    '    }',
    `    window.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: "${mermaidTheme}" });`,
    '    var res = await window.mermaid.render("apsis-canvas-mmd", source);',
    '    var svg = typeof res === "string" ? res : (res && res.svg ? res.svg : "");',
    '    if (!svg || svg.indexOf("<svg") === -1) {',
    '      showError("Mermaid returned empty output.");',
    '      return;',
    '    }',
    '    root.innerHTML = svg;',
    '  } catch (err) {',
    '    showError(err && err.message ? err.message : String(err));',
    '  }',
    '})();',
    '</script>',
    '</body>',
    '</html>',
  ].join('\n')
}

function buildReactSandboxDoc(
  code: string,
  title: string,
  cspMeta: string,
  palette: ArtifactThemePalette,
  runtimes?: ArtifactRuntimeBundle,
  lightBackdrop = false,
): string {
  const safeReact = runtimes?.react ? escapeInlineScriptContent(runtimes.react) : ''
  const safeReactDom = runtimes?.reactDom ? escapeInlineScriptContent(runtimes.reactDom) : ''
  const safeSucrase = runtimes?.sucrase ? escapeInlineScriptContent(runtimes.sucrase) : ''
  const serializedCode = escapeInlineScriptContent(JSON.stringify(code))

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    cspMeta,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    buildThemeBaseStyle(palette, lightBackdrop),
    'body{padding:16px;}',
    '</style>',
    '</head>',
    '<body>',
    '<div id="root"></div>',
    safeReact ? `<script>${safeReact}</script>` : '',
    safeReactDom ? `<script>${safeReactDom}</script>` : '',
    safeSucrase ? `<script>${safeSucrase}</script>` : '',
    '<script>',
    '(function(){',
    '  var rootEl = document.getElementById("root");',
    `  var userSource = ${serializedCode};`,
    '  function showError(label, detail) {',
    '    rootEl.textContent = "";',
    '    var box = document.createElement("div");',
    '    box.className = "apsis-error-box";',
    '    var head = document.createElement("div");',
    '    head.className = "apsis-error-title";',
    '    head.textContent = label;',
    '    var body = document.createElement("div");',
    '    body.textContent = String(detail || "Unknown error");',
    '    box.appendChild(head);',
    '    box.appendChild(body);',
    '    rootEl.appendChild(box);',
    '  }',
    '  try {',
    '    var React = window.React;',
    '    var ReactDOM = window.ReactDOM;',
    '    var Sucrase = window.ApsisSucrase;',
    '    if (!React || !ReactDOM || !Sucrase || typeof Sucrase.transform !== "function") {',
    '      showError("Runtime unavailable", "Offline React/Sucrase runtimes failed to load.");',
    '      return;',
    '    }',
    '    var jsxRuntime = {',
    '      Fragment: React.Fragment,',
    '      jsx: function(type, props, key) {',
    '        var next = Object.assign({}, props);',
    '        if (key !== undefined) next.key = key;',
    '        return React.createElement(type, next);',
    '      },',
    '      jsxs: function(type, props, key) {',
    '        var next = Object.assign({}, props);',
    '        if (key !== undefined) next.key = key;',
    '        return React.createElement(type, next);',
    '      }',
    '    };',
    '    var modules = {',
    '      "react": Object.assign({ default: React }, React),',
    '      "react-dom": Object.assign({ default: ReactDOM }, ReactDOM),',
    '      "react-dom/client": Object.assign({ default: ReactDOM }, ReactDOM),',
    '      "react/jsx-runtime": jsxRuntime',
    '    };',
    '    function apsisRequire(id) {',
    '      if (Object.prototype.hasOwnProperty.call(modules, id)) return modules[id];',
    '      throw new Error("Module \\"" + id + "\\" is not available in the offline React sandbox.");',
    '    }',
    '    class ApsisErrorBoundary extends React.Component {',
    '      constructor(props) { super(props); this.state = { error: null }; }',
    '      static getDerivedStateFromError(error) { return { error: error }; }',
    '      render() {',
    '        if (this.state.error) {',
    '          return React.createElement("div", { className: "apsis-error-box" },',
    '            React.createElement("div", { className: "apsis-error-title" }, "React runtime error"),',
    '            React.createElement("div", null, this.state.error.message || String(this.state.error))',
    '          );',
    '        }',
    '        return this.props.children;',
    '      }',
    '    }',
    '    function mountExported(exported) {',
    '      var Component = null;',
    '      if (typeof exported === "function") {',
    '        Component = exported;',
    '      } else if (exported && typeof exported.default === "function") {',
    '        Component = exported.default;',
    '      } else if (exported && typeof exported.App === "function") {',
    '        Component = exported.App;',
    '      } else if (exported && typeof exported.Component === "function") {',
    '        Component = exported.Component;',
    '      } else if (exported && typeof exported === "object") {',
    '        var keys = Object.keys(exported);',
    '        for (var i = 0; i < keys.length; i += 1) {',
    '          if (typeof exported[keys[i]] === "function") { Component = exported[keys[i]]; break; }',
    '        }',
    '      }',
    '      if (!Component) {',
    '        showError("No React component exported", "Export a default React component (e.g. export default function App() { ... }).");',
    '        return;',
    '      }',
    '      var element = React.createElement(ApsisErrorBoundary, null, React.createElement(Component));',
    '      if (typeof ReactDOM.createRoot === "function") {',
    '        ReactDOM.createRoot(rootEl).render(element);',
    '      } else {',
    '        showError("Runtime unavailable", "Offline ReactDOM runtime does not expose createRoot.");',
    '      }',
    '    }',
    '    var compiled = Sucrase.transform(userSource, {',
    '      transforms: ["typescript", "jsx", "imports"],',
    '      jsxRuntime: "classic"',
    '    }).code;',
    '    var mod = { exports: {} };',
    '    window.__APSIS_MODULE_ENV__ = {',
    '      require: apsisRequire,',
    '      module: mod,',
    '      exports: mod.exports,',
    '      React: React,',
    '      ReactDOM: ReactDOM,',
    '      mount: mountExported,',
    '      showError: showError',
    '    };',
    '    var wrapped = "(function(env){\\n"',
    '      + "var require = env.require, module = env.module, exports = env.exports, React = env.React, ReactDOM = env.ReactDOM;\\n"',
    '      + "try {\\n" + compiled + "\\n;env.mount(module.exports);\\n"',
    '      + "} catch (err) { env.showError(\\"React runtime error\\", err && err.message ? err.message : String(err)); }\\n"',
    '      + "})(window.__APSIS_MODULE_ENV__);";',
    '    var blob = new Blob([wrapped], { type: "text/javascript" });',
    '    var blobUrl = URL.createObjectURL(blob);',
    '    var scriptEl = document.createElement("script");',
    '    scriptEl.src = blobUrl;',
    '    var cleanup = function() {',
    '      URL.revokeObjectURL(blobUrl);',
    '      try { delete window.__APSIS_MODULE_ENV__; } catch (_) { window.__APSIS_MODULE_ENV__ = undefined; }',
    '    };',
    '    scriptEl.onload = cleanup;',
    '    scriptEl.onerror = function() {',
    '      cleanup();',
    '      showError("React execution error", "Failed to execute compiled component script.");',
    '    };',
    '    document.body.appendChild(scriptEl);',
    '  } catch (err) {',
    '    showError("React compile error", err && err.message ? err.message : String(err));',
    '  }',
    '})();',
    '</script>',
    '</body>',
    '</html>',
  ].join('\n')
}

export interface BuildArtifactSandboxOptions {
  readonly kind: ArtifactKind
  readonly code: string
  readonly title: string
  readonly allowExternal: boolean
  readonly runtimes?: ArtifactRuntimeBundle
  readonly palette?: ArtifactThemePalette
  readonly backdrop?: 'theme' | 'light'
}

/**
 * Construct the full isolated HTML document passed to `<iframe sandbox="allow-scripts" srcDoc={...}>`.
 * NEVER pairs with `allow-same-origin`.
 */
export function buildArtifactSandboxSrcDoc(options: BuildArtifactSandboxOptions): string {
  const palette = options.palette ?? FALLBACK_SYSTEM_PALETTE
  const lightBackdrop = options.backdrop === 'light'
  const csp = buildArtifactCsp(options.allowExternal)
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp)}">`

  switch (options.kind) {
    case 'html':
      return buildHtmlSandboxDoc(options.code, options.title, cspMeta, palette, lightBackdrop)
    case 'svg':
      return buildSvgSandboxDoc(options.code, options.title, cspMeta, palette, lightBackdrop)
    case 'markdown':
      return buildMarkdownSandboxDoc(options.code, options.title, cspMeta, palette, lightBackdrop)
    case 'mermaid':
      return buildMermaidSandboxDoc(
        options.code,
        options.title,
        cspMeta,
        palette,
        options.runtimes?.mermaid,
        lightBackdrop,
      )
    case 'react':
      return buildReactSandboxDoc(options.code, options.title, cspMeta, palette, options.runtimes, lightBackdrop)
  }
}
