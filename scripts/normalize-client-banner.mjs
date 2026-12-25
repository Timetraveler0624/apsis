#!/usr/bin/env node
/**
 * Build & wrap a `dsh.client` browser bundle into `window.__ModuleLoader__.load({ id, factory })`.
 * Supports lightningcss-compiled CSS Modules (`*.module.css`), global CSS (`*.css`),
 * prepend-ordered stylesheets (`*.css?prepend`, e.g. `@layer` declarations), tail-anchored
 * stylesheets (`*.css?tail`, e.g. `host-overrides.css` pinned after DSH 0.3.0 `DocumentStyles`),
 * inline CSS text (`*.css?inline`), and lifecycle-managed DOM injection via `virtual:apsis-styles`
 * (zero top-level DOM side effects for zero-residue hot disable on DSH 0.3.0-rc.5).
 *
 * Usage: node scripts/normalize-client-banner.mjs [--pkg-dir <dir>] [--entry <relPath>] [--out <relPath>]
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { transform as transformCss } from 'lightningcss'
import { build } from 'tsdown'

export const PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]

const VIRTUAL_STYLES_SPECIFIER = 'virtual:apsis-styles'
const VIRTUAL_STYLES_ID = '\0apsis-styles-runtime.mjs'
const CSS_MODULE_PREFIX = '\0apsis-css-module:'
const CSS_GLOBAL_PREFIX = '\0apsis-css-global:'
const CSS_PREPEND_PREFIX = '\0apsis-css-prepend:'
const CSS_TAIL_PREFIX = '\0apsis-css-tail:'
const CSS_INLINE_PREFIX = '\0apsis-css-inline:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

const APSIS_STYLES_RUNTIME_SOURCE = `
export const apsisStyles = [];
const byId = new Map();
const TAIL_COORDINATOR_KEY = Symbol.for('apsis.styles.tailCoordinator');

function getOrCreateTailCoordinator(targetDoc) {
  const head = targetDoc.head;
  let coordinator = targetDoc[TAIL_COORDINATOR_KEY];
  if (coordinator && coordinator.head === head) {
    return coordinator;
  }
  if (coordinator && typeof coordinator.disposeAll === 'function') {
    coordinator.disposeAll();
  }
  const groups = [];
  let syncing = false;
  let observer = null;

  const collectOrderedTailElements = () => {
    const ordered = [];
    for (const group of groups) {
      for (const el of group) {
        if (el.isConnected || el.parentNode === head) {
          ordered.push(el);
        }
      }
    }
    return ordered;
  };

  const ensureTailOrder = () => {
    if (syncing) return;
    const ordered = collectOrderedTailElements();
    if (ordered.length === 0) return;
    // Check whether all active tail elements (in group registration order) are already
    // the final contiguous element children of head.
    let node = head.lastElementChild;
    let alreadyAtTail = true;
    for (let i = ordered.length - 1; i >= 0; i--) {
      if (node !== ordered[i]) {
        alreadyAtTail = false;
        break;
      }
      node = node ? node.previousElementSibling : null;
    }
    if (alreadyAtTail) return;
    syncing = true;
    try {
      for (const el of ordered) {
        if (el.isConnected || el.parentNode === head) {
          head.appendChild(el);
        }
      }
    } finally {
      if (observer && typeof observer.takeRecords === 'function') {
        observer.takeRecords();
      }
      syncing = false;
    }
  };

  const ensureObserver = () => {
    if (observer || groups.length === 0) return;
    const ObserverCtor =
      targetDoc.defaultView && typeof targetDoc.defaultView.MutationObserver === 'function'
        ? targetDoc.defaultView.MutationObserver
        : typeof MutationObserver === 'function'
          ? MutationObserver
          : null;
    if (!ObserverCtor) return;
    observer = new ObserverCtor(() => {
      ensureTailOrder();
    });
    observer.observe(head, { childList: true });
  };

  const teardownIfEmpty = () => {
    if (groups.length > 0) return;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (targetDoc[TAIL_COORDINATOR_KEY] === coordinator) {
      delete targetDoc[TAIL_COORDINATOR_KEY];
    }
  };

  coordinator = {
    head,
    register(tailElements) {
      if (!tailElements || tailElements.length === 0) {
        return () => {};
      }
      const group = tailElements.slice();
      groups.push(group);
      ensureObserver();
      ensureTailOrder();
      let unregistered = false;
      return () => {
        if (unregistered) return;
        unregistered = true;
        const idx = groups.indexOf(group);
        if (idx !== -1) groups.splice(idx, 1);
        if (groups.length === 0) {
          teardownIfEmpty();
        } else {
          ensureTailOrder();
        }
      };
    },
    disposeAll() {
      groups.length = 0;
      teardownIfEmpty();
    },
  };

  targetDoc[TAIL_COORDINATOR_KEY] = coordinator;
  return coordinator;
}

export function registerStyle(id, css, options) {
  const prepend = Boolean(options && options.prepend);
  const tail = !prepend && Boolean(options && options.tail);
  const existing = byId.get(id);
  if (existing !== undefined) {
    existing.css = css;
    existing.prepend = prepend;
    existing.tail = tail;
    return;
  }
  const entry = { id, css, prepend, tail };
  byId.set(id, entry);
  apsisStyles.push(entry);
}

export const apsisStylesRegistry = { registerStyle };

export function mountApsisStyles(doc) {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!targetDoc || !targetDoc.head) {
    return () => {};
  }
  const head = targetDoc.head;
  const mounted = [];
  const tailMounted = [];
  const prependEntries = apsisStyles.filter(entry => entry.prepend);
  const appendEntries = apsisStyles.filter(entry => !entry.prepend && !entry.tail);
  const tailEntries = apsisStyles.filter(entry => entry.tail);

  const prependAnchor = head.firstChild;
  for (const entry of prependEntries) {
    const el = targetDoc.createElement('style');
    el.setAttribute('data-apsis-style', entry.id);
    el.setAttribute('data-apsis-style-placement', 'prepend');
    el.textContent = entry.css;
    head.insertBefore(el, prependAnchor);
    mounted.push(el);
  }

  for (const entry of appendEntries) {
    const el = targetDoc.createElement('style');
    el.setAttribute('data-apsis-style', entry.id);
    el.textContent = entry.css;
    head.appendChild(el);
    mounted.push(el);
  }

  for (const entry of tailEntries) {
    const el = targetDoc.createElement('style');
    el.setAttribute('data-apsis-style', entry.id);
    el.setAttribute('data-apsis-style-placement', 'tail');
    el.textContent = entry.css;
    head.appendChild(el);
    mounted.push(el);
    tailMounted.push(el);
  }

  let disposed = false;
  const unregisterTail =
    tailMounted.length > 0
      ? getOrCreateTailCoordinator(targetDoc).register(tailMounted)
      : () => {};

  return () => {
    if (disposed) return;
    disposed = true;
    unregisterTail();
    for (const el of mounted) {
      el.remove();
    }
    mounted.length = 0;
    tailMounted.length = 0;
  };
}
`

function isBareSpecifier(specifier) {
  return !specifier.startsWith('.') && !specifier.startsWith('\0') && !isAbsolute(specifier)
}

function resolveCssPath(pkgDir, source, importer) {
  if (isBareSpecifier(source)) {
    const req = createRequire(join(pkgDir, 'package.json'))
    return req.resolve(source)
  }
  if (importer && !importer.startsWith('\0')) {
    return resolve(dirname(importer), source)
  }
  return resolve(pkgDir, source)
}

function deterministicStyleId(pkgName, pkgDir, absFile) {
  const rel = relative(pkgDir, absFile).split(sep).join('/')
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    return `${pkgName}/${rel}`
  }
  const normalizedAbs = absFile.split(sep).join('/')
  const nmMarker = '/node_modules/'
  const nmIdx = normalizedAbs.lastIndexOf(nmMarker)
  if (nmIdx !== -1) {
    return `${pkgName}/node_modules/${normalizedAbs.slice(nmIdx + nmMarker.length)}`
  }
  const sanitizedRel = rel.replace(/^[A-Za-z]:\//, '').replace(/^(\.\.\/)+/, '').replace(/^\/+/, '')
  return `${pkgName}/${sanitizedRel}`
}

const __scriptDir = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__scriptDir, '..')

let cachedEsbuild
function loadOptionalEsbuild() {
  if (cachedEsbuild !== undefined) return cachedEsbuild
  const anchorCandidates = [
    join(REPO_ROOT, 'package.json'),
    join(REPO_ROOT, 'packages', 'ui-shell', 'package.json'),
  ]
  for (const anchor of anchorCandidates) {
    if (!existsSync(anchor)) continue
    const req = createRequire(anchor)
    try {
      cachedEsbuild = req('esbuild')
      return cachedEsbuild
    } catch {
      // Try resolving via root `tsx` or `vite` dependencies (zero extra installs).
      for (const carrier of ['tsx', 'vite']) {
        try {
          const carrierPkg = req.resolve(`${carrier}/package.json`)
          const carrierReq = createRequire(carrierPkg)
          cachedEsbuild = carrierReq('esbuild')
          return cachedEsbuild
        } catch {
          // Continue searching carriers.
        }
      }
    }
  }
  cachedEsbuild = null
  return null
}

function escapeJsonStringForJs(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function createApsisCssPlugin(pkgName, pkgDir, cssPayloadPlaceholders) {
  const virtualCssTargets = new Map()
  const nonce = randomBytes(8).toString('hex')
  let cssPayloadSeq = 0

  const stashCssLiteral = (cssText) => {
    if (!cssPayloadPlaceholders) {
      return escapeJsonStringForJs(cssText)
    }
    const token = `__APSIS_CSS_PAYLOAD_${nonce}_${String(cssPayloadSeq++)}__`
    cssPayloadPlaceholders.set(token, escapeJsonStringForJs(cssText))
    return JSON.stringify(token)
  }

  const registerVirtualTarget = (prefix, absPath) => {
    const styleId = deterministicStyleId(pkgName, pkgDir, absPath)
    let virtualId = `${prefix}${styleId}${CSS_VIRTUAL_SUFFIX}`
    const existing = virtualCssTargets.get(virtualId)
    if (existing && existing.absPath !== absPath) {
      const disambiguator = createHash('sha256').update(absPath).digest('hex').slice(0, 8)
      virtualId = `${prefix}${styleId}#${disambiguator}${CSS_VIRTUAL_SUFFIX}`
    }
    virtualCssTargets.set(virtualId, { absPath, styleId })
    return virtualId
  }

  return {
    name: 'apsis-client-css',
    resolveId: {
      order: 'pre',
      handler(source, importer) {
        if (source === VIRTUAL_STYLES_SPECIFIER) {
          return VIRTUAL_STYLES_ID
        }
        if (source.endsWith('.css?inline')) {
          const abs = resolveCssPath(pkgDir, source.slice(0, -'?inline'.length), importer)
          return registerVirtualTarget(CSS_INLINE_PREFIX, abs)
        }
        if (source.endsWith('.css?prepend')) {
          const abs = resolveCssPath(pkgDir, source.slice(0, -'?prepend'.length), importer)
          return registerVirtualTarget(CSS_PREPEND_PREFIX, abs)
        }
        if (source.endsWith('.css?tail')) {
          const abs = resolveCssPath(pkgDir, source.slice(0, -'?tail'.length), importer)
          return registerVirtualTarget(CSS_TAIL_PREFIX, abs)
        }
        if (source.endsWith('.module.css')) {
          const abs = resolveCssPath(pkgDir, source, importer)
          return registerVirtualTarget(CSS_MODULE_PREFIX, abs)
        }
        if (source.endsWith('.css')) {
          const abs = resolveCssPath(pkgDir, source, importer)
          return registerVirtualTarget(CSS_GLOBAL_PREFIX, abs)
        }
        return null
      },
    },
    load(id) {
      if (id === VIRTUAL_STYLES_ID) {
        return APSIS_STYLES_RUNTIME_SOURCE
      }

      if (id.startsWith(CSS_INLINE_PREFIX)) {
        const target = virtualCssTargets.get(id)
        if (!target) return null
        const source = readFileSync(target.absPath)
        const { code } = transformCss({
          filename: target.styleId,
          code: source,
          minify: true,
        })
        return `export default ${stashCssLiteral(code.toString())};`
      }

      if (id.startsWith(CSS_MODULE_PREFIX)) {
        const target = virtualCssTargets.get(id)
        if (!target) return null
        const source = readFileSync(target.absPath)
        const { code, exports: cssExports } = transformCss({
          filename: target.styleId,
          code: source,
          cssModules: { pattern: '[hash]_[local]' },
          minify: true,
        })
        const classMap = {}
        const entries = Object.entries(cssExports ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        for (const [local, exp] of entries) {
          classMap[local] = exp.name
        }
        return {
          code:
            `import { apsisStylesRegistry } from ${JSON.stringify(VIRTUAL_STYLES_SPECIFIER)};\n` +
            `apsisStylesRegistry.registerStyle(${JSON.stringify(target.styleId)}, ${stashCssLiteral(code.toString())}, { prepend: false });\n` +
            `export default ${JSON.stringify(classMap)};\n`,
          moduleSideEffects: 'no-treeshake',
        }
      }

      if (
        id.startsWith(CSS_PREPEND_PREFIX)
        || id.startsWith(CSS_TAIL_PREFIX)
        || id.startsWith(CSS_GLOBAL_PREFIX)
      ) {
        const prepend = id.startsWith(CSS_PREPEND_PREFIX)
        const tail = id.startsWith(CSS_TAIL_PREFIX)
        const target = virtualCssTargets.get(id)
        if (!target) return null
        const source = readFileSync(target.absPath)
        const { code } = transformCss({
          filename: target.styleId,
          code: source,
          minify: true,
        })
        return {
          code:
            `import { apsisStylesRegistry } from ${JSON.stringify(VIRTUAL_STYLES_SPECIFIER)};\n` +
            `apsisStylesRegistry.registerStyle(${JSON.stringify(target.styleId)}, ${stashCssLiteral(code.toString())}, { prepend: ${String(prepend)}, tail: ${String(tail)} });\n` +
            `export {};\n`,
          moduleSideEffects: 'no-treeshake',
        }
      }

      return null
    },
  }
}

export async function buildClientBundle(options = {}) {
  const pkgDir = resolve(options.pkgDir ?? process.cwd())
  const outRel = options.out ?? 'lib/client.browser.js'
  const manifestPath = join(pkgDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

  if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
    throw new Error(`[normalize-client-banner] Missing package name in ${manifestPath}`)
  }

  const defaultEntryCandidates = ['src/client/index.tsx', 'src/client/index.ts']
  const entryRel =
    options.entry ??
    defaultEntryCandidates.find(candidate => existsSync(join(pkgDir, candidate)))

  if (!entryRel) {
    throw new Error(
      `[normalize-client-banner] No client entry found in ${pkgDir} (checked ${defaultEntryCandidates.join(', ')})`,
    )
  }

  const extraExternals = Array.isArray(manifest.dsh?.client?.external) ? manifest.dsh.client.external : []
  const platformClientSubpaths = PLATFORM_MODULES
    .filter(mod => mod.startsWith('@deepseek-ai/'))
    .map(mod => `${mod}/client`)
  const externals = [...new Set([...PLATFORM_MODULES, ...platformClientSubpaths, ...extraExternals])]

  const tempOutDir = mkdtempSync(join(tmpdir(), 'apsis-client-staging-'))
  const esbuild = loadOptionalEsbuild()
  const cssPayloadPlaceholders = new Map()

  try {
    await build({
      cwd: pkgDir,
      entry: { 'client.raw': entryRel },
      outDir: tempOutDir,
      format: ['cjs'],
      platform: 'browser',
      target: 'es2022',
      // Prefer esbuild minification below so standard double-quoted JS string literals are
      // preserved for downstream bundle-inspection guards; fall back to Rolldown minify if absent.
      minify: !esbuild,
      dts: false,
      sourcemap: false,
      clean: true,
      define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
      },
      plugins: [createApsisCssPlugin(manifest.name, pkgDir, cssPayloadPlaceholders)],
      outputOptions: {
        exports: 'named',
      },
      deps: {
        neverBundle: externals,
      },
    })

    const stagedCjsCandidates = [
      join(tempOutDir, 'client.raw.cjs'),
      join(tempOutDir, 'client.raw.js'),
    ]
    const stagedFile = stagedCjsCandidates.find(file => existsSync(file))
    if (!stagedFile) {
      throw new Error(`[normalize-client-banner] tsdown did not emit expected CJS bundle in ${tempOutDir}`)
    }

    let rawBody = readFileSync(stagedFile, 'utf8')
    if (esbuild) {
      const minified = await esbuild.transform(rawBody, {
        loader: 'js',
        target: 'es2022',
        minifyWhitespace: true,
        minifyIdentifiers: true,
        minifySyntax: false,
        charset: 'utf8',
        legalComments: 'none',
      })
      rawBody = minified.code.trimEnd()
    }
    for (const [token, jsonLiteral] of cssPayloadPlaceholders.entries()) {
      rawBody = rawBody
        .replaceAll(`"${token}"`, jsonLiteral)
        .replaceAll(`'${token}'`, jsonLiteral)
        .replaceAll(`\`${token}\``, jsonLiteral)
    }
    const wrapped =
      `window.__ModuleLoader__.load({\n` +
      `  id: ${JSON.stringify(manifest.name)},\n` +
      `  factory: (require) => {\n` +
      `    var module = { exports: {} };\n` +
      `    var exports = module.exports;\n` +
      `${rawBody}\n` +
      `    return module.exports;\n` +
      `  }\n` +
      `});\n`

    const finalOutPath = resolve(pkgDir, outRel)
    mkdirSync(dirname(finalOutPath), { recursive: true })
    const encoded = Buffer.from(wrapped, 'utf8')
    writeFileSync(finalOutPath, encoded)
    return {
      packageName: manifest.name,
      outPath: finalOutPath,
      outRel,
      bytes: encoded.byteLength,
    }
  } finally {
    rmSync(tempOutDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      'pkg-dir': { type: 'string' },
      entry: { type: 'string' },
      out: { type: 'string', default: 'lib/client.browser.js' },
    },
    strict: true,
  })

  const res = await buildClientBundle({
    pkgDir: values['pkg-dir'],
    entry: values.entry,
    out: values.out,
  })
  process.stdout.write(
    `[normalize-client-banner] Built ${res.packageName} -> ${res.outRel} (${String(res.bytes)} bytes)\n`,
  )
}
