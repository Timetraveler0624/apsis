#!/usr/bin/env node
/**
 * Merges the Vite-built fusion landing page (`dist-landing/`) into the
 * Astro/Starlight docs output (`dist/`) with strict collision detection.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_ROOT = path.resolve(__dirname, '..');
const DOCS_DIST = path.join(SITE_ROOT, 'dist');
const LANDING_DIST = path.join(SITE_ROOT, 'dist-landing');
const ALLOWED_SHARED = new Set(['favicon.svg', 'dango-cat.png']);

if (!fs.existsSync(DOCS_DIST)) {
  console.error('[merge-landing] dist/ not found. Run astro build first.');
  process.exit(1);
}
if (!fs.existsSync(LANDING_DIST)) {
  console.error('[merge-landing] dist-landing/ not found. Run landing vite build first.');
  process.exit(1);
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const files = walk(LANDING_DIST);
const collisions = [];

for (const srcFile of files) {
  const rel = path.relative(LANDING_DIST, srcFile).replace(/\\/g, '/');
  const dstFile = path.join(DOCS_DIST, rel);
  if (fs.existsSync(dstFile) && !ALLOWED_SHARED.has(rel)) {
    collisions.push(rel);
  }
}

if (collisions.length > 0) {
  console.error(
    `[merge-landing] Refusing to overwrite unexpected path collision(s) between landing and docs:\n  - ${collisions.join('\n  - ')}`,
  );
  process.exit(1);
}

for (const srcFile of files) {
  const rel = path.relative(LANDING_DIST, srcFile).replace(/\\/g, '/');
  const dstFile = path.join(DOCS_DIST, rel);
  fs.mkdirSync(path.dirname(dstFile), { recursive: true });
  fs.copyFileSync(srcFile, dstFile);
}

fs.rmSync(LANDING_DIST, { recursive: true, force: true });
console.log(`[merge-landing] Merged ${files.length} landing asset(s) into dist/ cleanly.`);

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patchSitemap() {
  const sitemapPath = path.join(DOCS_DIST, 'sitemap-0.xml');
  if (!fs.existsSync(sitemapPath)) {
    console.error('[merge-landing] Expected dist/sitemap-0.xml to exist after astro build.');
    process.exit(1);
  }

  const siteUrl = (process.env.SITE_URL || 'https://apsis.dangolab.com').replace(/\/+$/, '');
  const rootLoc = `${siteUrl}/`;
  const enRedirectLoc = `${siteUrl}/en/`;

  let xml = fs.readFileSync(sitemapPath, 'utf8');

  // Remove the client-side /en/ redirect shim from the sitemap.
  const enEntryPattern = new RegExp(
    `<url>\\s*<loc>${escapeRegex(enRedirectLoc)}</loc>[\\s\\S]*?</url>`,
    'g',
  );
  xml = xml.replace(enEntryPattern, '');

  // Ensure the merged landing homepage `/` is listed first in sitemap-0.xml.
  const rootEntry = `<url><loc>${rootLoc}</loc></url>`;
  if (!xml.includes(`<loc>${rootLoc}</loc>`)) {
    const urlsetOpen = xml.match(/<urlset\b[^>]*>/);
    if (!urlsetOpen) {
      console.error('[merge-landing] Malformed dist/sitemap-0.xml: missing <urlset> tag.');
      process.exit(1);
    }
    xml = xml.replace(urlsetOpen[0], `${urlsetOpen[0]}${rootEntry}`);
  }

  if (!xml.includes(`<loc>${rootLoc}</loc>`) || xml.includes(`<loc>${enRedirectLoc}</loc>`)) {
    console.error('[merge-landing] Sitemap post-check failed.');
    process.exit(1);
  }

  fs.writeFileSync(sitemapPath, xml, 'utf8');
  const totalUrls = (xml.match(/<url>/g) || []).length;
  console.log(
    `[merge-landing] Patched dist/sitemap-0.xml (${totalUrls} URLs; includes ${rootLoc}, excludes ${enRedirectLoc}).`,
  );
}

patchSitemap();
