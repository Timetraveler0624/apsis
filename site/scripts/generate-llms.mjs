import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SITE_ROOT = path.resolve(__dirname, '..');
const DOCS_ROOT = path.join(SITE_ROOT, 'src', 'content', 'docs');
const DIST_ROOT = path.join(SITE_ROOT, 'dist');
const SITE_URL = (process.env.SITE_URL || 'https://apsis.dangolab.com').replace(/\/+$/, '');

const SECTIONS = [
  {
    id: 'overview',
    zhTitle: '文档总览',
    enTitle: 'Documentation Overview',
    slugs: ['docs'],
  },
  {
    id: 'getting-started',
    zhTitle: '快速上手',
    enTitle: 'Getting Started',
    slugs: [
      'docs/getting-started/welcome',
      'docs/getting-started/install',
      'docs/getting-started/first-model',
      'docs/getting-started/first-session',
    ],
  },
  {
    id: 'guides',
    zhTitle: '日常体验与伙伴世界',
    enTitle: 'Daily Guides & Partners',
    slugs: [
      'docs/guides/partners-and-persona',
      'docs/guides/memory-and-journal',
      'docs/guides/lounge-and-atlas',
      'docs/guides/chat-workflow',
      'docs/guides/appearance-and-updates',
    ],
  },
  {
    id: 'advanced',
    zhTitle: '进阶能力与可扩展生态',
    enTitle: 'Advanced & Ecosystem',
    slugs: [
      'docs/advanced/mcp-servers',
      'docs/advanced/skills-and-presets',
      'docs/advanced/subagents-and-lsp',
      'docs/advanced/automations-and-web',
    ],
  },
  {
    id: 'reference',
    zhTitle: '精确参考手册',
    enTitle: 'Reference',
    slugs: [
      'docs/reference/shortcuts-and-commands',
      'docs/reference/data-and-storage',
      'docs/reference/privacy-and-security',
      'docs/reference/troubleshooting',
    ],
  },
];

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'");
  }
  return trimmed;
}

function parseFrontmatter(raw) {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return { data: {}, body: normalized };
  }

  const yamlBlock = match[1];
  const body = match[2];
  const data = {};
  const lines = yamlBlock.split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!keyMatch) continue;

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    if (rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      const folded = rest.startsWith('>');
      const blockLines = [];
      let j = i + 1;
      while (j < lines.length && (/^\s+/.test(lines[j]) || lines[j].trim() === '')) {
        blockLines.push(lines[j].replace(/^\s+/, ''));
        j += 1;
      }
      i = j - 1;
      data[key] = (folded ? blockLines.join(' ') : blockLines.join('\n')).trim();
    } else if (rest !== '') {
      data[key] = stripQuotes(rest);
    }
  }

  return { data, body };
}

function extractAttr(tag, name) {
  const doubleMatch = tag.match(new RegExp(`\\b${name}="([^"]*)"`));
  if (doubleMatch) return doubleMatch[1];
  const singleMatch = tag.match(new RegExp(`\\b${name}='([^']*)'`));
  if (singleMatch) return singleMatch[1];
  return '';
}

function cleanProseSegment(segment) {
  let text = segment;

  // Remove JSX comments and HTML comments
  text = text.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  text = text.replace(/<!--[\s\S]*?-->/g, '');

  // Remove top-level ESM import/export lines (single or multi-line)
  text = text.replace(/^[ \t]*import\s+(?:[\s\S]*?\s+from\s+)?['"][^'"]+['"];?[ \t]*$/gm, '');
  text = text.replace(/^[ \t]*export\s+(?:const|let|var|function|default)\b[^\n]*$/gm, '');

  // Convert Starlight <LinkCard ... /> into clean flush-left Markdown list items
  text = text.replace(/^[ \t]*<LinkCard\b[\s\S]*?\/>/gm, (tag) => {
    const title = extractAttr(tag, 'title');
    const description = extractAttr(tag, 'description');
    const href = extractAttr(tag, 'href');
    const fullUrl = href.startsWith('/') ? `${SITE_URL}${href}` : href;
    if (!title) return '';
    const linkPart = fullUrl ? `[${title}](${fullUrl})` : title;
    return description ? `- ${linkPart}: ${description}` : `- ${linkPart}`;
  });

  // Convert <Card title="...">...</Card>
  text = text.replace(/<Card\b([^>]*)>([\s\S]*?)<\/Card>/g, (_m, attrs, inner) => {
    const title = extractAttr(attrs, 'title');
    const cleanedInner = inner.trim();
    return title ? `### ${title}\n\n${cleanedInner}` : cleanedInner;
  });

  // Convert <TabItem label="...">...</TabItem>
  text = text.replace(/<TabItem\b([^>]*)>([\s\S]*?)<\/TabItem>/g, (_m, attrs, inner) => {
    const label = extractAttr(attrs, 'label');
    const cleanedInner = inner.trim();
    return label ? `#### ${label}\n\n${cleanedInner}` : cleanedInner;
  });

  // Convert <Aside type="..." title="...">...</Aside>
  text = text.replace(/<Aside\b([^>]*)>([\s\S]*?)<\/Aside>/g, (_m, attrs, inner) => {
    const title = extractAttr(attrs, 'title') || extractAttr(attrs, 'type') || 'Note';
    const lines = inner
      .trim()
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');
    return `> **${title}**\n${lines}`;
  });

  // Unwrap remaining PascalCase MDX/JSX component tags while keeping inner prose
  text = text.replace(/<\/?[A-Z][A-Za-z0-9_.]*(?:\s+[^>]*?)?\s*\/?>/g, '');

  return text;
}

function cleanMdxBody(body) {
  // Split around fenced code blocks so code examples remain untouched
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const segments = [];
  let current = [];
  let inFence = false;
  let fenceMarker = '';

  for (const line of lines) {
    const fenceMatch = line.match(/^(\s*)(```+|~~~+)/);
    if (!inFence && fenceMatch) {
      if (current.length) {
        segments.push({ code: false, text: current.join('\n') });
        current = [];
      }
      inFence = true;
      fenceMarker = fenceMatch[2][0];
      current.push(line);
    } else if (inFence && fenceMatch && fenceMatch[2][0] === fenceMarker && line.trim().replace(/[`~]/g, '') === '') {
      current.push(line);
      segments.push({ code: true, text: current.join('\n') });
      current = [];
      inFence = false;
      fenceMarker = '';
    } else {
      current.push(line);
    }
  }

  if (current.length) {
    segments.push({ code: inFence, text: current.join('\n') });
  }

  const rebuilt = segments
    .map((seg) => (seg.code ? seg.text : cleanProseSegment(seg.text)))
    .join('\n');

  return rebuilt.replace(/\n{3,}/g, '\n\n').trim();
}

function resolveDocFile(locale, slug) {
  const baseDir = locale === 'en' ? path.join(DOCS_ROOT, 'en') : DOCS_ROOT;
  const candidates = [
    path.join(baseDir, `${slug}.mdx`),
    path.join(baseDir, `${slug}.md`),
    path.join(baseDir, slug, 'index.mdx'),
    path.join(baseDir, slug, 'index.md'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function collectExtraSlugs(locale, knownSlugs) {
  const docsBase = locale === 'en' ? path.join(DOCS_ROOT, 'en', 'docs') : path.join(DOCS_ROOT, 'docs');
  if (!fs.existsSync(docsBase)) return [];

  const extras = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('_')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(mdx?|markdown)$/i.test(entry.name)) {
        const rel = path
          .relative(locale === 'en' ? path.join(DOCS_ROOT, 'en') : DOCS_ROOT, full)
          .replace(/\\/g, '/')
          .replace(/\/index\.(mdx?|markdown)$/i, '')
          .replace(/\.(mdx?|markdown)$/i, '');
        if (!knownSlugs.has(rel)) {
          extras.push(rel);
        }
      }
    }
  }
  walk(docsBase);
  return extras.sort();
}

function slugToUrl(locale, slug) {
  const prefix = locale === 'en' ? '/en' : '';
  return `${SITE_URL}${prefix}/${slug}/`;
}

function loadLocaleSections(locale) {
  const known = new Set();
  const loaded = [];

  for (const section of SECTIONS) {
    const entries = [];
    for (const slug of section.slugs) {
      known.add(slug);
      const filePath = resolveDocFile(locale, slug);
      if (!filePath) {
        console.warn(`[generate-llms] Missing doc for locale=${locale}: ${slug}`);
        continue;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      entries.push({
        slug,
        url: slugToUrl(locale, slug),
        title: data.title || slug,
        description: data.description || '',
        body: cleanMdxBody(body),
      });
    }
    if (entries.length > 0) {
      loaded.push({
        id: section.id,
        title: locale === 'en' ? section.enTitle : section.zhTitle,
        entries,
      });
    }
  }

  const extras = collectExtraSlugs(locale, known);
  if (extras.length > 0) {
    const extraEntries = extras.map((slug) => {
      const filePath = resolveDocFile(locale, slug);
      const raw = fs.readFileSync(filePath, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      return {
        slug,
        url: slugToUrl(locale, slug),
        title: data.title || slug,
        description: data.description || '',
        body: cleanMdxBody(body),
      };
    });
    loaded.push({
      id: 'additional',
      title: locale === 'en' ? 'Additional Pages' : '其他页面',
      entries: extraEntries,
    });
  }

  return loaded;
}

function buildLlmsIndex(zhSections, enSections) {
  const lines = [
    '# Apsis (星回)',
    '',
    '> Apsis (星回) is an open-source, local-first AI Agent Harness and desktop companion workspace built on DeepSeek Harness (DSH). It combines plaintext long-term memory, independent partner personas, multi-agent lounges, a 3D Star Atlas, and extensible MCP/ACP/LSP local tools.',
    '',
    '## Key Facts & Links',
    '',
    `- Official Website & Downloads: ${SITE_URL}/ (Windows, macOS, Linux)`,
    '- GitHub Repository: https://github.com/Timetraveler0624/apsis (MIT License)',
    '- Upstream Foundation: Built via clean plugin extension on DeepSeek Harness (DSH) / Cordis',
    '- Creator: Dango (团子) — https://dangolab.com/ · https://github.com/Timetraveler0624',
    `- Web Documentation: Simplified Chinese (${SITE_URL}/docs/) & English (${SITE_URL}/en/docs/)`,
    '',
    'For complete single-file Markdown corpora suitable for direct LLM ingestion, fetch the full-text indexes below.',
    '',
    '## Full-Text Documentation Corpora',
    '',
    `- [简体中文完整文档 (Full Chinese Docs)](${SITE_URL}/llms-full.txt): Complete Markdown aggregation of all Simplified Chinese Apsis documentation pages.`,
    `- [Full English Documentation](${SITE_URL}/en/llms-full.txt): Complete Markdown aggregation of all English Apsis documentation pages.`,
    '',
  ];

  for (const section of zhSections) {
    lines.push(`## ${section.title}`);
    lines.push('');
    for (const entry of section.entries) {
      const desc = entry.description ? `: ${entry.description}` : '';
      lines.push(`- [${entry.title}](${entry.url})${desc}`);
    }
    lines.push('');
  }

  for (const section of enSections) {
    lines.push(`## ${section.title} (English)`);
    lines.push('');
    for (const entry of section.entries) {
      const desc = entry.description ? `: ${entry.description}` : '';
      lines.push(`- [${entry.title}](${entry.url})${desc}`);
    }
    lines.push('');
  }

  return `${lines.join('\n').trim()}\n`;
}

function buildFullCorpus(locale, sections) {
  const isEn = locale === 'en';
  const headerLines = isEn
    ? [
        '# Apsis Documentation (Full English Corpus)',
        '',
        '> Complete Markdown export of all English Apsis documentation pages, ordered by section.',
        `> Index: ${SITE_URL}/llms.txt`,
        `> Web Docs: ${SITE_URL}/en/docs/`,
        '',
      ]
    : [
        '# Apsis（星回）官方文档（简体中文全量文本）',
        '',
        '> Apsis 简体中文官方文档完整纯 Markdown 聚合文本，按文档板块顺序排列。',
        `> 目录索引: ${SITE_URL}/llms.txt`,
        `> 在线文档: ${SITE_URL}/docs/`,
        '',
      ];

  const blocks = [headerLines.join('\n').trim()];

  for (const section of sections) {
    for (const entry of section.entries) {
      const parts = [
        `## ${entry.title}`,
        '',
        `- Section: ${section.title}`,
        `- URL: ${entry.url}`,
      ];
      if (entry.description) {
        parts.push(`- Summary: ${entry.description}`);
      }
      if (entry.body) {
        parts.push('', entry.body);
      }
      blocks.push(parts.join('\n').trim());
    }
  }

  return `${blocks.join('\n\n---\n\n')}\n`;
}

function main() {
  if (!fs.existsSync(DOCS_ROOT)) {
    throw new Error(`Docs directory not found: ${DOCS_ROOT}`);
  }

  const zhSections = loadLocaleSections('root');
  const enSections = loadLocaleSections('en');

  const llmsTxt = buildLlmsIndex(zhSections, enSections);
  const zhFullTxt = buildFullCorpus('root', zhSections);
  const enFullTxt = buildFullCorpus('en', enSections);

  fs.mkdirSync(DIST_ROOT, { recursive: true });
  fs.mkdirSync(path.join(DIST_ROOT, 'en'), { recursive: true });

  const indexOut = path.join(DIST_ROOT, 'llms.txt');
  const zhOut = path.join(DIST_ROOT, 'llms-full.txt');
  const enOut = path.join(DIST_ROOT, 'en', 'llms-full.txt');

  fs.writeFileSync(indexOut, llmsTxt, 'utf8');
  fs.writeFileSync(zhOut, zhFullTxt, 'utf8');
  fs.writeFileSync(enOut, enFullTxt, 'utf8');

  const zhCount = zhSections.reduce((sum, s) => sum + s.entries.length, 0);
  const enCount = enSections.reduce((sum, s) => sum + s.entries.length, 0);

  console.log(
    `[generate-llms] Generated llms.txt, llms-full.txt (${zhCount} zh-CN pages), and en/llms-full.txt (${enCount} en pages) for ${SITE_URL}`,
  );
}

main();
