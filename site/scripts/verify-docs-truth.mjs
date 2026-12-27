#!/usr/bin/env node
/**
 * Apsis documentation truth & hygiene verifier (zero external dependencies).
 *
 * Dynamically extracts source-of-truth constants from the Apsis monorepo and
 * asserts that the documentation site (`site/src/`) and built-in `apsis-doc`
 * skill (`packages/agent-profile/skills/apsis-doc/`) stay drift-free,
 * open-source clean, and route-symmetric across zh-CN / en locales.
 *
 * Usage:
 *   node scripts/verify-docs-truth.mjs              # Verify all ready docs + reference + apsis-doc; report TODO placeholders as [PENDING]
 *   node scripts/verify-docs-truth.mjs --mode=all   # Strict CI gate: fail if any TODO placeholder or cross-section check is incomplete
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SITE_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SITE_ROOT, '..');
const DOCS_ROOT = path.join(SITE_ROOT, 'src', 'content', 'docs');
const ZH_DOCS_DIR = path.join(DOCS_ROOT, 'docs');
const EN_DOCS_DIR = path.join(DOCS_ROOT, 'en', 'docs');
const APSIS_DOC_DIR = path.join(REPO_ROOT, 'packages', 'agent-profile', 'skills', 'apsis-doc');

const args = new Set(process.argv.slice(2));
const STRICT_ALL = args.has('--mode=all') || args.has('--strict');

const failures = [];
const pendings = [];
let passCount = 0;

function relPath(absPath) {
  return path.relative(REPO_ROOT, absPath).replace(/\\/g, '/');
}

function pass(label) {
  passCount += 1;
  console.log(`  [PASS] ${label}`);
}

function fail(label, detail) {
  failures.push({ label, detail });
  console.error(`  [FAIL] ${label}\n         ${detail}`);
}

function pending(label, detail) {
  if (STRICT_ALL) {
    fail(label, `[--mode=all] ${detail}`);
  } else {
    pendings.push({ label, detail });
    console.log(`  [PENDING] ${label} — ${detail}`);
  }
}

function readText(absPath) {
  if (!fs.existsSync(absPath)) {
    throw new Error(`Required file not found: ${relPath(absPath)}`);
  }
  return fs.readFileSync(absPath, 'utf8');
}

function walkFiles(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (!predicate || predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function isPlaceholderDoc(content) {
  return /^>\s*\*\*TODO\*\*/m.test(content) || /底座骨架占位|placeholder scaffold/i.test(content);
}

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseFrontmatter(raw) {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { valid: false, data: {}, body: normalized };

  const data = {};
  const lines = match[1].split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) continue;
    const key = keyMatch[1];
    const rest = keyMatch[2].trim();
    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const folded = rest.startsWith('>');
      const block = [];
      let j = i + 1;
      while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
        block.push(lines[j].replace(/^\s+/, ''));
        j += 1;
      }
      i = j - 1;
      data[key] = (folded ? block.join(' ') : block.join('\n')).trim();
    } else if (rest !== '') {
      data[key] = stripQuotes(rest);
    }
  }
  return { valid: true, data, body: match[2] };
}

function extractRequiredMatch(sourceText, regex, sourceLabel, desc) {
  const match = sourceText.match(regex);
  if (!match) {
    fail(`Extract ${desc}`, `Pattern ${regex} not matched in ${sourceLabel}`);
    return null;
  }
  return match;
}

function assertTokensPresent(targetLabel, content, tokens) {
  const missing = tokens.filter((t) => !content.includes(t));
  if (missing.length > 0) {
    fail(targetLabel, `Missing expected token(s): ${missing.join(', ')}`);
  } else {
    pass(`${targetLabel} (${tokens.length} token(s))`);
  }
}

// ============================================================================
// 1. Source-of-Truth Extraction & Cross-Verification
// ============================================================================
function verifySourceTruth() {
  console.log('\n[1/3] Source-of-Truth Extraction & Cross-Verification');

  // --- 1a. Host env.ts: default ports & home directory isolation ---
  const envFile = path.join(REPO_ROOT, 'apps', 'host', 'src', 'env.ts');
  const envSrc = readText(envFile);
  const prodPortMatch = extractRequiredMatch(
    envSrc,
    /DEFAULT_APSIS_PROD_PORT\s*=\s*(\d+)/,
    relPath(envFile),
    'DEFAULT_APSIS_PROD_PORT',
  );
  const devPortMatch = extractRequiredMatch(
    envSrc,
    /DEFAULT_APSIS_DEV_PORT\s*=\s*(\d+)/,
    relPath(envFile),
    'DEFAULT_APSIS_DEV_PORT',
  );
  const prodHomeMatch = extractRequiredMatch(
    envSrc,
    /join\(baseUserHome,\s*'(\.apsis)'\)/,
    relPath(envFile),
    'prod home dir',
  );
  const devHomeMatch = extractRequiredMatch(
    envSrc,
    /join\(baseUserHome,\s*'(\.apsis-dev)'\)/,
    relPath(envFile),
    'dev home dir',
  );
  const dshGuardMatch = extractRequiredMatch(
    envSrc,
    /joinPathForPlatform\(userHomeDir,\s*'(\.dsh)'/,
    relPath(envFile),
    'upstream .dsh guard',
  );

  const prodPort = prodPortMatch?.[1] ?? '3181';
  const devPort = devPortMatch?.[1] ?? '3180';
  const prodHome = `~/${prodHomeMatch?.[1] ?? '.apsis'}`;
  const devHome = `~/${devHomeMatch?.[1] ?? '.apsis-dev'}`;
  const forbiddenDsh = `~/${dshGuardMatch?.[1] ?? '.dsh'}`;

  if (prodPort === '3181' && devPort === '3180') {
    pass(`Source env.ts ports verified (prod=${prodPort}, dev=${devPort})`);
  } else {
    fail('Source env.ts ports', `Unexpected ports prod=${prodPort}, dev=${devPort}`);
  }

  // --- 1b. Bundle presets ---
  const presetsDir = path.join(REPO_ROOT, 'packages', 'bundle-app', 'presets');
  const presetFiles = walkFiles(presetsDir, (_full, name) => name.endsWith('.patch.yml'));
  const sourcePresetIds = presetFiles.map((f) => path.basename(f, '.patch.yml'));
  const requiredPresets = ['apsis-chat', 'apsis-task', 'apsis-creator'];
  const missingSourcePresets = requiredPresets.filter((p) => !sourcePresetIds.includes(p));
  if (missingSourcePresets.length > 0) {
    fail('Source presets directory', `Missing preset file(s): ${missingSourcePresets.join(', ')}`);
  } else {
    pass(`Source presets verified (${sourcePresetIds.join(', ')})`);
  }

  // --- 1c. Memory layout.ts & trace-logger.ts ---
  const layoutFile = path.join(REPO_ROOT, 'packages', 'memory', 'src', 'layout.ts');
  const layoutSrc = readText(layoutFile);
  const idxDirMatch = extractRequiredMatch(
    layoutSrc,
    /dshHomePath\('cache',\s*'memory-index'\)/,
    relPath(layoutFile),
    'external index dir',
  );
  const idxFileMatch = extractRequiredMatch(
    layoutSrc,
    /join\(externalIndexRootDir,\s*agentId,\s*'(index\.sqlite)'\)/,
    relPath(layoutFile),
    'external sqlite filename',
  );
  const tracePathMatch = extractRequiredMatch(
    layoutSrc,
    /dshHomePath\('logs',\s*'(memory-trace\.jsonl)'\)/,
    relPath(layoutFile),
    'memory trace path',
  );

  const traceLoggerFile = path.join(REPO_ROOT, 'packages', 'memory', 'src', 'trace-logger.ts');
  const traceLoggerSrc = readText(traceLoggerFile);
  const memoryIndexFile = path.join(REPO_ROOT, 'packages', 'memory', 'src', 'index.ts');
  const memoryIndexSrc = readText(memoryIndexFile);
  const workerScriptFile = path.join(REPO_ROOT, 'packages', 'memory', 'src', 'index-worker', 'worker-script.ts');
  const workerScriptSrc = readText(workerScriptFile);

  const traceTokensInSource = [
    ['queryLength', traceLoggerSrc],
    ['topNearMissVec', traceLoggerSrc],
    ['vectorReady', workerScriptSrc],
    ["kind: 'recall'", memoryIndexSrc],
    ["kind: 'dreaming'", memoryIndexSrc],
    ["kind: 'governance'", memoryIndexSrc],
  ];
  const missingTraceSrc = traceTokensInSource
    .filter(([tok, src]) => !src.includes(tok))
    .map(([tok]) => tok);
  if (missingTraceSrc.length === 0 && idxDirMatch && idxFileMatch && tracePathMatch) {
    pass('Source memory layout & trace-logger verified (cache/memory-index, index.sqlite, logs/memory-trace.jsonl)');
  } else {
    fail('Source memory layout / trace-logger', `Missing tokens in source: ${missingTraceSrc.join(', ')}`);
  }

  // --- 1d. Appearance store: 10 theme IDs ---
  const appearanceFile = path.join(
    REPO_ROOT,
    'packages',
    'ui-shell',
    'src',
    'client',
    'settings',
    'appearance-store.ts',
  );
  const appearanceSrc = readText(appearanceFile);
  const catalogBlockMatch = extractRequiredMatch(
    appearanceSrc,
    /export const APSIS_THEME_CATALOG[\s\S]*?Object\.freeze\(\[([\s\S]*?)\]\)/,
    relPath(appearanceFile),
    'APSIS_THEME_CATALOG',
  );
  const sourceThemeIds = [];
  if (catalogBlockMatch) {
    const idRe = /\bid:\s*'([a-z0-9-]+)'/g;
    let m;
    while ((m = idRe.exec(catalogBlockMatch[1])) !== null) {
      sourceThemeIds.push(m[1]);
    }
  }
  const expectedThemes = [
    'nord',
    'neutral-gray',
    'graphite',
    'warm-charcoal',
    'slate-teal',
    'mist-violet',
    'night',
    'blue-hour',
    'misty-rain',
    'ink-teal',
  ];
  const themeMismatch =
    sourceThemeIds.length !== expectedThemes.length ||
    expectedThemes.some((id, idx) => sourceThemeIds[idx] !== id);
  if (themeMismatch) {
    fail(
      'Source APSIS_THEME_CATALOG',
      `Expected [${expectedThemes.join(', ')}], extracted [${sourceThemeIds.join(', ')}]`,
    );
  } else {
    pass(`Source APSIS_THEME_CATALOG verified (${sourceThemeIds.length} themes)`);
  }

  // --- 1e. Update source: GitHub owner/repo, mirror URL & landing release parity ---
  const updateSourceFile = path.join(REPO_ROOT, 'apps', 'desktop', 'src', 'update-source.ts');
  const updateSourceSrc = readText(updateSourceFile);
  const ownerMatch = extractRequiredMatch(
    updateSourceSrc,
    /owner:\s*'([^']+)'/,
    relPath(updateSourceFile),
    'update-source owner',
  );
  const repoMatch = extractRequiredMatch(
    updateSourceSrc,
    /repo:\s*'([^']+)'/,
    relPath(updateSourceFile),
    'update-source repo',
  );
  const mirrorUrlMatch = extractRequiredMatch(
    updateSourceSrc,
    /MIRROR_UPDATE_URL\s*=\s*'([^']+)'/,
    relPath(updateSourceFile),
    'MIRROR_UPDATE_URL',
  );
  const githubRepoSlug = `${ownerMatch?.[1] ?? ''}/${repoMatch?.[1] ?? ''}`;
  const mirrorUpdateUrl = mirrorUrlMatch?.[1] ?? '';
  if (githubRepoSlug === 'Timetraveler0624/apsis') {
    pass(`Source update-source.ts GitHub repo verified (${githubRepoSlug})`);
  } else {
    fail('Source update-source.ts GitHub repo', `Extracted "${githubRepoSlug}"`);
  }
  if (mirrorUpdateUrl === 'https://dl.dangolab.com/apsis/') {
    pass(`Source update-source.ts mirror URL verified (${mirrorUpdateUrl})`);
  } else {
    fail('Source update-source.ts mirror URL', `Extracted "${mirrorUpdateUrl}"`);
  }

  const embeddingIndexFile = path.join(REPO_ROOT, 'packages', 'memory', 'src', 'embedding', 'index.ts');
  const embeddingIndexSrc = readText(embeddingIndexFile);
  const hfMirrorMatch = extractRequiredMatch(
    embeddingIndexSrc,
    /DEFAULT_HF_MIRROR_ENDPOINT\s*=\s*'([^']+)'/,
    relPath(embeddingIndexFile),
    'DEFAULT_HF_MIRROR_ENDPOINT',
  );
  const hfMirrorUrl = hfMirrorMatch?.[1] ?? '';
  if (hfMirrorUrl === 'https://hf-mirror.com') {
    pass(`Source memory embedding HF mirror verified (${hfMirrorUrl})`);
  } else {
    fail('Source memory embedding HF mirror', `Extracted "${hfMirrorUrl}"`);
  }

  const desktopPkgFile = path.join(REPO_ROOT, 'apps', 'desktop', 'package.json');
  const desktopVersion = JSON.parse(readText(desktopPkgFile)).version;
  const landingReleaseFile = path.join(SITE_ROOT, 'landing', 'src', 'release.ts');
  if (!fs.existsSync(landingReleaseFile)) {
    fail('Landing release.ts exists', `Missing ${relPath(landingReleaseFile)}`);
  } else {
    const landingReleaseSrc = readText(landingReleaseFile);
    assertTokensPresent('Landing release.ts parity with desktop version, mirror & CI filenames', landingReleaseSrc, [
      `VERSION = 'v${desktopVersion}'`,
      `MIRROR = '${mirrorUpdateUrl}'`,
      `https://github.com/${githubRepoSlug}`,
      "file: 'win-x64.exe'",
      "file: 'mac-arm64.dmg'",
      "file: 'mac-x64.dmg'",
      "file: 'linux-x86_64.AppImage'",
    ]);
  }

  // --- 1f. Core slash commands exist in source ---
  const slashSourceChecks = [
    ['/btw', path.join(REPO_ROOT, 'packages', 'ui-shell', 'src', 'client', 'chat', 'register-btw-trigger.ts'), "BTW_COMMAND_NAME = 'btw'"],
    ['/feedback', path.join(REPO_ROOT, 'packages', 'ui-shell', 'src', 'client', 'feedback', 'entries.ts'), "name: 'feedback'"],
    ['/ui-mode', path.join(REPO_ROOT, 'packages', 'core-infra', 'src', 'client', 'ui-mode-client.ts'), "UI_MODE_SLASH_COMMAND_NAME = 'ui-mode'"],
    ['/agent', path.join(REPO_ROOT, 'packages', 'agent-profile', 'src', 'index.ts'), "'agent'"],
    ['/mode', path.join(REPO_ROOT, 'packages', 'agent-profile', 'src', 'index.ts'), "'mode'"],
    ['/group', path.join(REPO_ROOT, 'packages', 'group-chat', 'src', 'index.ts'), "'group'"],
    ['/memory', path.join(REPO_ROOT, 'packages', 'memory', 'src', 'index.ts'), "'memory'"],
    ['/plan', path.join(presetsDir, 'apsis-task.patch.yml'), 'plan-mode'],
    ['/compact', path.join(presetsDir, 'apsis-chat.patch.yml'), 'command-compact'],
  ];
  const missingSlashInSrc = slashSourceChecks
    .filter(([, file, needle]) => !readText(file).includes(needle))
    .map(([cmd]) => cmd);
  if (missingSlashInSrc.length > 0) {
    fail('Source slash commands', `Not verified in source: ${missingSlashInSrc.join(', ')}`);
  } else {
    pass(`Source slash commands verified (${slashSourceChecks.map(([c]) => c).join(', ')})`);
  }

  // --- 1g. Cross-check Chinese reference manuals (Section D) ---
  const refShortcutsFile = path.join(ZH_DOCS_DIR, 'reference', 'shortcuts-and-commands.mdx');
  const refStorageFile = path.join(ZH_DOCS_DIR, 'reference', 'data-and-storage.mdx');
  const refPrivacyFile = path.join(ZH_DOCS_DIR, 'reference', 'privacy-and-security.mdx');
  const refTroubleshootFile = path.join(ZH_DOCS_DIR, 'reference', 'troubleshooting.mdx');

  const refShortcuts = readText(refShortcutsFile);
  const refStorage = readText(refStorageFile);
  const refPrivacy = readText(refPrivacyFile);
  const refTroubleshoot = readText(refTroubleshootFile);
  const refCombined = [refShortcuts, refStorage, refPrivacy, refTroubleshoot].join('\n');

  assertTokensPresent('Reference docs: isolated homes & ports', refStorage, [
    prodHome,
    devHome,
    forbiddenDsh,
    prodPort,
    devPort,
  ]);
  assertTokensPresent('Reference docs: core presets', refShortcuts, requiredPresets);
  assertTokensPresent('Reference docs: core slash commands', refShortcuts, [
    '/btw',
    '/plan',
    '/compact',
    '/feedback',
    '/ui-mode',
    '/memory',
    '/agent',
    '/mode',
    '/group',
  ]);
  assertTokensPresent('Reference docs: external index & memory-trace schema', refStorage, [
    'cache/memory-index',
    'index.sqlite',
    'logs/memory-trace.jsonl',
    'queryLength',
    'topNearMissVec',
    'vectorReady',
    'recall',
    'dreaming',
    'governance',
  ]);
  assertTokensPresent('Reference docs: GitHub repo slug & dual-source mirror', refTroubleshoot, [
    githubRepoSlug,
    mirrorUpdateUrl,
    hfMirrorUrl,
    prodPort,
    devPort,
    forbiddenDsh,
    'cache/memory-index',
    'index.sqlite',
    'logs/memory-trace.jsonl',
    'vectorReady',
    'topNearMissVec',
  ]);
  assertTokensPresent('Reference privacy doc: GitHub repo, mirror & isolation', refPrivacy, [
    githubRepoSlug,
    mirrorUpdateUrl,
    hfMirrorUrl,
    forbiddenDsh,
    'DSH_TELEMETRY_DISABLED',
  ]);
  assertTokensPresent('ZH guides/appearance-and-updates.mdx: dual-source mirror', readText(path.join(ZH_DOCS_DIR, 'guides', 'appearance-and-updates.mdx')), [
    mirrorUpdateUrl,
    githubRepoSlug,
  ]);
  assertTokensPresent('EN guides/appearance-and-updates.mdx: dual-source mirror', readText(path.join(EN_DOCS_DIR, 'guides', 'appearance-and-updates.mdx')), [
    mirrorUpdateUrl,
    githubRepoSlug,
  ]);
  assertTokensPresent('Site astro.config.mjs: GitHub repo slug', readText(path.join(SITE_ROOT, 'astro.config.mjs')), [
    githubRepoSlug,
  ]);

  // --- 1g-en. Cross-check English reference manuals (Section D) ---
  const enRefShortcuts = readText(path.join(EN_DOCS_DIR, 'reference', 'shortcuts-and-commands.mdx'));
  const enRefStorage = readText(path.join(EN_DOCS_DIR, 'reference', 'data-and-storage.mdx'));
  const enRefPrivacy = readText(path.join(EN_DOCS_DIR, 'reference', 'privacy-and-security.mdx'));
  const enRefTroubleshoot = readText(path.join(EN_DOCS_DIR, 'reference', 'troubleshooting.mdx'));

  assertTokensPresent('EN Reference docs: isolated homes & ports', enRefStorage, [
    prodHome,
    devHome,
    forbiddenDsh,
    prodPort,
    devPort,
  ]);
  assertTokensPresent('EN Reference docs: core presets', enRefShortcuts, requiredPresets);
  assertTokensPresent('EN Reference docs: core slash commands', enRefShortcuts, [
    '/btw',
    '/plan',
    '/compact',
    '/feedback',
    '/ui-mode',
    '/memory',
    '/agent',
    '/mode',
    '/group',
  ]);
  assertTokensPresent('EN Reference docs: external index & memory-trace schema', enRefStorage, [
    'cache/memory-index',
    'index.sqlite',
    'logs/memory-trace.jsonl',
    'queryLength',
    'topNearMissVec',
    'vectorReady',
    'recall',
    'dreaming',
    'governance',
  ]);
  assertTokensPresent('EN Reference docs: troubleshooting, mirror & GitHub repo slug', enRefTroubleshoot, [
    githubRepoSlug,
    mirrorUpdateUrl,
    hfMirrorUrl,
    prodPort,
    devPort,
    forbiddenDsh,
    'cache/memory-index',
    'index.sqlite',
    'logs/memory-trace.jsonl',
    'vectorReady',
    'topNearMissVec',
  ]);
  assertTokensPresent('EN Reference privacy doc: GitHub repo, mirror & isolation', enRefPrivacy, [
    githubRepoSlug,
    mirrorUpdateUrl,
    hfMirrorUrl,
    forbiddenDsh,
    'DSH_TELEMETRY_DISABLED',
  ]);

  // --- 1h. Cross-check built-in apsis-doc skill ---
  const apsisDocFiles = walkFiles(APSIS_DOC_DIR, (_full, name) => /\.(md|mdx|mjs)$/i.test(name));
  const apsisDocMarkdown = apsisDocFiles
    .filter((f) => f.endsWith('.md'))
    .map((f) => readText(f))
    .join('\n');
  const memDiagFile = path.join(APSIS_DOC_DIR, 'references', 'memory-diagnostics.md');

  if (!fs.existsSync(memDiagFile)) {
    fail('apsis-doc memory-diagnostics.md', `Missing ${relPath(memDiagFile)}`);
  } else {
    const memDiag = readText(memDiagFile);
    assertTokensPresent('apsis-doc SKILL.md references memory-diagnostics.md', readText(path.join(APSIS_DOC_DIR, 'SKILL.md')), [
      'references/memory-diagnostics.md',
      prodHome,
      devHome,
      forbiddenDsh,
    ]);
    assertTokensPresent('apsis-doc memory-diagnostics.md truth contract', memDiag, [
      'cache/memory-index/<agentId>/index.sqlite',
      'logs/memory-trace.jsonl',
      'queryLength',
      'topNearMissVec',
      'vectorReady',
      'recall',
      'dreaming',
      'governance',
      '.forgotten.jsonl',
      '/memory rebuild',
    ]);
    assertTokensPresent('apsis-doc aggregate presets & index path', apsisDocMarkdown, [
      ...requiredPresets,
      'cache/memory-index',
      'index.sqlite',
    ]);
  }

  // --- 1i. Forbidden stale path `memory/memory.db` / `memory.db` check ---
  const memoryDbRe = /\bmemory\/memory\.db\b|\bmemory\.db\b/i;
  const apsisDocDbHits = [];
  for (const file of apsisDocFiles) {
    const text = readText(file);
    if (memoryDbRe.test(text)) {
      apsisDocDbHits.push(relPath(file));
    }
  }
  if (apsisDocDbHits.length > 0) {
    fail('No stale memory.db in apsis-doc', `Found in: ${apsisDocDbHits.join(', ')}`);
  } else {
    pass('No stale memory.db in apsis-doc');
  }

  const allDocFiles = walkFiles(DOCS_ROOT, (_full, name) => /\.mdx?$/i.test(name));
  const readyDbHits = [];
  const placeholderDbHits = [];
  for (const file of allDocFiles) {
    const text = readText(file);
    if (memoryDbRe.test(text)) {
      if (isPlaceholderDoc(text)) {
        placeholderDbHits.push(relPath(file));
      } else {
        readyDbHits.push(relPath(file));
      }
    }
  }
  if (readyDbHits.length > 0) {
    fail('No stale memory.db in ready docs', `Found in: ${readyDbHits.join(', ')}`);
  } else {
    pass('No stale memory.db in all ready docs');
  }
  if (placeholderDbHits.length > 0) {
    pending(
      'Stale memory.db in TODO placeholder doc(s)',
      `Still present in unauthored placeholder(s): ${placeholderDbHits.join(', ')}`,
    );
  }

  // --- 1j. 10 Themes parity check across source (IDs + i18n labels) & docs ---
  const i18nFile = path.join(REPO_ROOT, 'packages', 'ui-shell', 'src', 'client', 'i18n.ts');
  const i18nSrc = readText(i18nFile);
  const themeLabelsById = new Map();
  for (const themeId of sourceThemeIds) {
    const keyRe = new RegExp(`'settings\\.appearance\\.theme\\.${themeId}\\.label':\\s*'([^']+)'`, 'g');
    const labels = [];
    let lm;
    while ((lm = keyRe.exec(i18nSrc)) !== null) {
      labels.push(lm[1]);
    }
    themeLabelsById.set(themeId, {
      zh: labels[0] ?? null,
      en: labels[1] ?? null,
    });
  }

  function checkThemesInDoc(label, docFile, localeKey) {
    const text = readText(docFile);
    if (isPlaceholderDoc(text)) {
      pending(
        label,
        `File is still a TODO placeholder (source truth ready: ${sourceThemeIds.join(', ')})`,
      );
      return;
    }
    const missing = [];
    for (const themeId of sourceThemeIds) {
      const i18nLabel = themeLabelsById.get(themeId)?.[localeKey];
      const matched = text.includes(themeId) || (i18nLabel && text.includes(i18nLabel));
      if (!matched) {
        missing.push(i18nLabel ? `${themeId} (${i18nLabel})` : themeId);
      }
    }
    if (missing.length > 0) {
      fail(label, `Missing theme(s): ${missing.join(', ')}`);
    } else {
      pass(`${label} (${sourceThemeIds.length} themes matched against source catalog & i18n)`);
    }
  }

  checkThemesInDoc(
    '10 themes parity in docs/guides/appearance-and-updates.mdx',
    path.join(ZH_DOCS_DIR, 'guides', 'appearance-and-updates.mdx'),
    'zh',
  );
  checkThemesInDoc(
    '10 themes parity in en/docs/guides/appearance-and-updates.mdx',
    path.join(EN_DOCS_DIR, 'guides', 'appearance-and-updates.mdx'),
    'en',
  );

  // Silence unused variable lint if refCombined is kept for quick checks
  if (!refCombined.includes('index.sqlite')) {
    fail('Reference docs sanity', 'Combined reference docs missing index.sqlite');
  }
}

// ============================================================================
// 2. Open-Source Sanitization & Path Hygiene Hard Gate
// ============================================================================
function verifySanitizationAndHygiene() {
  console.log('\n[2/3] Open-Source Sanitization & Path Hygiene Gate');

  const scanTargets = [
    ...walkFiles(path.join(SITE_ROOT, 'src'), (_full, name) =>
      /\.(mdx?|astro|ts|tsx|js|mjs|css|json|ya?ml|txt)$/i.test(name),
    ),
    ...walkFiles(path.join(SITE_ROOT, 'landing', 'src'), (_full, name) =>
      /\.(html|ts|tsx|js|mjs|css|frag|vert|json|txt)$/i.test(name),
    ),
    ...(fs.existsSync(path.join(SITE_ROOT, 'landing', 'index.html'))
      ? [path.join(SITE_ROOT, 'landing', 'index.html')]
      : []),
    ...walkFiles(APSIS_DOC_DIR, (_full, name) =>
      /\.(mdx?|ts|js|mjs|json|ya?ml|txt)$/i.test(name),
    ),
  ];

  const rules = [
    {
      name: 'Local absolute drive path',
      regex: /[A-Za-z]:[\\/](?:Users|workspace|asset)[\\/]/gi,
    },
    {
      name: 'Concrete macOS user home path',
      regex: /\/Users\/(?!<)[A-Za-z0-9._-]+\//g,
    },
    {
      name: 'Internal phase / step / wave / UX codename',
      regex: /\b(?:Phase\s+\d+|Step\s+[A-Z]-\d+|W-\d{2}|UX-\d+)\b/g,
    },
  ];

  const extraTerms = (process.env.APSIS_EXTRA_FORBIDDEN_TERMS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extraTerms.length > 0) {
    const escaped = extraTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    rules.push({
      name: 'Custom forbidden term',
      regex: new RegExp(escaped, 'gi'),
    });
  }

  const violations = [];
  for (const file of scanTargets) {
    const raw = readText(file);
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      for (const rule of rules) {
        rule.regex.lastIndex = 0;
        const m = rule.regex.exec(line);
        if (m) {
          violations.push(`${relPath(file)}:${idx + 1} [${rule.name}] matched "${m[0]}"`);
        }
      }
    }
  }

  if (violations.length > 0) {
    fail(
      `Open-source hygiene scan (${scanTargets.length} files)`,
      `Found ${violations.length} violation(s):\n         - ${violations.join('\n         - ')}`,
    );
  } else {
    pass(`Open-source hygiene & path cleanliness verified across ${scanTargets.length} files`);
  }
}

// ============================================================================
// 3. Bilingual Route Symmetry & Frontmatter Validation
// ============================================================================
function verifyBilingualSymmetry() {
  console.log('\n[3/3] Bilingual Route Symmetry & Frontmatter Metadata');

  const zhFiles = walkFiles(ZH_DOCS_DIR, (_full, name) => /\.mdx?$/i.test(name));
  const enFiles = walkFiles(EN_DOCS_DIR, (_full, name) => /\.mdx?$/i.test(name));

  const zhRelSet = new Set(zhFiles.map((f) => path.relative(ZH_DOCS_DIR, f).replace(/\\/g, '/')));
  const enRelSet = new Set(enFiles.map((f) => path.relative(EN_DOCS_DIR, f).replace(/\\/g, '/')));

  const missingInEn = [...zhRelSet].filter((r) => !enRelSet.has(r));
  const missingInZh = [...enRelSet].filter((r) => !zhRelSet.has(r));

  if (missingInEn.length > 0 || missingInZh.length > 0) {
    const parts = [];
    if (missingInEn.length > 0) parts.push(`missing in en/docs/: ${missingInEn.join(', ')}`);
    if (missingInZh.length > 0) parts.push(`missing in docs/: ${missingInZh.join(', ')}`);
    fail('zh-CN <-> en route 1:1 symmetry', parts.join('; '));
  } else {
    pass(`zh-CN <-> en route 1:1 symmetry verified (${zhRelSet.size} pairs)`);
  }

  const metaErrors = [];
  const zhPlaceholders = [];
  const enPlaceholders = [];

  for (const file of [...zhFiles, ...enFiles]) {
    const raw = readText(file);
    const { valid, data } = parseFrontmatter(raw);
    const rel = relPath(file);
    if (!valid) {
      metaErrors.push(`${rel}: missing YAML frontmatter block`);
    } else {
      if (!data.title || !data.title.trim()) {
        metaErrors.push(`${rel}: empty or missing title`);
      }
      if (!data.description || !data.description.trim()) {
        metaErrors.push(`${rel}: empty or missing description`);
      }
    }
    if (isPlaceholderDoc(raw)) {
      if (file.startsWith(EN_DOCS_DIR)) {
        enPlaceholders.push(path.relative(EN_DOCS_DIR, file).replace(/\\/g, '/'));
      } else {
        zhPlaceholders.push(path.relative(ZH_DOCS_DIR, file).replace(/\\/g, '/'));
      }
    }
  }

  if (metaErrors.length > 0) {
    fail('Frontmatter title & description', metaErrors.join('; '));
  } else {
    pass(`All ${zhFiles.length + enFiles.length} bilingual docs have non-empty title & description`);
  }

  const zhReadyCount = zhFiles.length - zhPlaceholders.length;
  const enReadyCount = enFiles.length - enPlaceholders.length;
  console.log(
    `  [INFO] Completion summary: zh-CN ${zhReadyCount}/${zhFiles.length} ready, en ${enReadyCount}/${enFiles.length} ready`,
  );
  if (zhPlaceholders.length > 0) {
    pending('Remaining zh-CN TODO placeholders', zhPlaceholders.join(', '));
  }
  if (enPlaceholders.length > 0) {
    pending('Remaining en TODO placeholders', enPlaceholders.join(', '));
  }
}

// ============================================================================
// Main
// ============================================================================
function main() {
  console.log(
    `[verify-docs-truth] Mode: ${STRICT_ALL ? 'all (strict CI gate)' : 'default (ready docs + section D + apsis-doc)'}`,
  );

  verifySourceTruth();
  verifySanitizationAndHygiene();
  verifyBilingualSymmetry();

  console.log(
    `\n[verify-docs-truth] Summary: ${passCount} passed, ${pendings.length} pending, ${failures.length} failed.`,
  );

  if (failures.length > 0) {
    process.exit(1);
  }
}

main();
