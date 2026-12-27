import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_ROOT = path.resolve(__dirname, '..', 'dist');

function walkHtml(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkHtml(full, out);
    } else if (entry.name.endsWith('.html')) {
      out.push(full);
    }
  }
  return out;
}

function fileToRoutePath(filePath) {
  const rel = path.relative(DIST_ROOT, filePath).replace(/\\/g, '/');
  if (rel === 'index.html') return '/';
  if (rel.endsWith('/index.html')) return `/${rel.slice(0, -'index.html'.length)}`;
  return `/${rel}`;
}

function resolveDistTarget(urlPath) {
  const clean = decodeURIComponent(urlPath).replace(/^\/+/, '');
  const exact = path.join(DIST_ROOT, clean);
  if (fs.existsSync(exact) && fs.statSync(exact).isFile()) {
    return exact;
  }
  const asIndex = path.join(DIST_ROOT, clean, 'index.html');
  if (fs.existsSync(asIndex) && fs.statSync(asIndex).isFile()) {
    return asIndex;
  }
  const asHtml = path.join(DIST_ROOT, `${clean}.html`);
  if (fs.existsSync(asHtml) && fs.statSync(asHtml).isFile()) {
    return asHtml;
  }
  return null;
}

function collectIds(html) {
  const ids = new Set();
  const re = /\bid=(?:"([^"]+)"|'([^']+)')/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    ids.add(m[1] ?? m[2]);
  }
  return ids;
}

function extractAnchorHrefs(html) {
  const stripped = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '');
  const hrefs = [];
  const re = /<a\b[^>]*?\bhref=(?:"([^"]*)"|'([^']*)')/gi;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    hrefs.push(m[1] ?? m[2]);
  }
  return hrefs;
}

function main() {
  if (!fs.existsSync(DIST_ROOT)) {
    console.error(`[check-links] dist/ not found at ${DIST_ROOT}. Run "pnpm build" first.`);
    process.exit(1);
  }

  const htmlFiles = walkHtml(DIST_ROOT);
  const idCache = new Map();
  const broken = [];
  let checkedLinks = 0;

  function getIds(targetPath) {
    if (!idCache.has(targetPath)) {
      idCache.set(targetPath, collectIds(fs.readFileSync(targetPath, 'utf8')));
    }
    return idCache.get(targetPath);
  }

  for (const htmlFile of htmlFiles) {
    const content = fs.readFileSync(htmlFile, 'utf8');
    const routePath = fileToRoutePath(htmlFile);
    const hrefs = extractAnchorHrefs(content);

    for (const rawHref of hrefs) {
      const href = rawHref.trim();
      if (
        !href ||
        href === '#' ||
        /^(?:https?:|mailto:|tel:|javascript:|data:)/i.test(href)
      ) {
        continue;
      }

      checkedLinks += 1;
      const resolved = new URL(href, `https://example.invalid${routePath}`);
      const targetFile = resolveDistTarget(resolved.pathname);

      if (!targetFile) {
        broken.push({ source: routePath, href, reason: 'target file not found' });
        continue;
      }

      if (resolved.hash && resolved.hash.length > 1 && targetFile.endsWith('.html')) {
        const fragment = decodeURIComponent(resolved.hash.slice(1));
        const ids = getIds(targetFile);
        if (!ids.has(fragment)) {
          broken.push({
            source: routePath,
            href,
            reason: `missing anchor #${fragment}`,
          });
        }
      }
    }
  }

  if (broken.length > 0) {
    console.error(`[check-links] Found ${broken.length} broken internal link(s):`);
    for (const item of broken) {
      console.error(`  - ${item.source} -> ${item.href} (${item.reason})`);
    }
    process.exit(1);
  }

  console.log(
    `[check-links] OK: verified ${checkedLinks} internal links across ${htmlFiles.length} HTML pages.`,
  );
}

main();
