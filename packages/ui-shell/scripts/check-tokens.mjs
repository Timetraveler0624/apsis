#!/usr/bin/env node
/**
 * Apsis UI-Shell visual-value token-hygiene auditor (Phase 4 Batch 0, brief §6).
 *
 * Scans `packages/ui-shell/src/` CSS (`*.css`, `*.module.css`, excluding `src/styles/tokens.css`)
 * and TS/TSX (`*.ts`, `*.tsx`, excluding `*.d.ts`, tests, and non-CSS prose tables in
 * `src/client/theme/dsw-mapping.ts`) for hardcoded visual values outside `tokens.css`:
 *
 *   1. Hardcoded colors (`#hex`, `rgb(`, `rgba(`, `hsl(`, `hsla(`, `oklch(`, `oklab(`,
 *      `lch(`, `lab(`, `hwb(`, `color(`, and CSS Color 4 named colors except
 *      `transparent`, `currentColor`, `inherit`, `none`).
 *      - `data:image/svg+xml` data URIs are ignored (static 160px grain SVG).
 *      - `#000` / `#000000` is whitelisted ONLY inside CSS `mask` / `-webkit-mask` /
 *        `mask-image` / `-webkit-mask-image` declarations (`.glass::after`).
 *   2. Hardcoded `px` values outside `var(--apsis-...)` / `tokens.css` (and numeric pixel
 *      literals inside React `style={{ ... }}` / `CSSProperties`), except the explicitly
 *      documented entries in `TOKEN_PX_WHITELIST`.
 *   3. Hardcoded durations (`ms` / `s`) outside `var(--apsis-dur-*)`, except `0ms` / `0s`.
 *   4. Undefined `var(--apsis-*)` references in CSS files not declared in `src/styles/tokens.css`,
 *      local CSS custom property declarations (`--apsis-*:`, `@property --apsis-*`), or runtime
 *      TS/TSX style injections (`style={{ '--apsis-*': ... }}` / `style.setProperty('--apsis-*', ...)`).
 *
 * Intentional per-line exceptions require an explicit auditable directive with a non-empty
 * reason: `/* apsis-token-allow: <reason> *\/` (CSS/TS/TSX) or `// apsis-token-allow: <reason>`
 * (TS/TSX) on the same line or the immediately preceding comment-only line.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_PACKAGE_ROOT = resolve(__filename, '..', '..');

/**
 * Documented pixel-value whitelist outside `tokens.css`.
 * Every entry maps a canonical unsigned `<number>px` literal to its spec rationale.
 */
export const TOKEN_PX_WHITELIST = Object.freeze({
  '0px': 'structural zero (brief §6)',
  '1px': 'minimum 1px hairline at dpr 1, @supports (backdrop-filter: blur(1px)) probe, and glass mask border (tokens.css / brief §6)',
  '2px': 'brief §2.3 rightbar drag hover indicator line width',
  '8px': 'brief §2.3 rightbar drag hitzone width',
  '16px': 'brief §2.3 floating rightbar slide-in horizontal travel offset',
  '160px': 'brief §2.1 static grain SVG tile size',
  '300px': 'brief §2.3 rightbar minimum resize width (native lower bound)',
  '768px': 'brief §2.2 sidebar drawer application-width breakpoint',
});

/**
 * Documented duration whitelist outside `var(--apsis-dur-*)`.
 */
export const TOKEN_DURATION_WHITELIST = Object.freeze({
  '0ms': 'structural zero duration (brief §6)',
  '0s': 'structural zero duration (brief §6)',
});

/**
 * Documented color keyword / mask-cutout whitelist outside `tokens.css`.
 */
export const TOKEN_COLOR_WHITELIST = Object.freeze({
  transparent: 'CSS structural transparent keyword',
  currentcolor: 'CSS structural currentColor keyword (case-insensitive)',
  inherit: 'CSS structural inherit keyword',
  none: 'CSS structural none keyword',
  'mask:#000': 'CSS mask-composite alpha cutout in .glass::after (00_shell.html:40 / tokens.css:162-163)',
  'mask:#000000': 'CSS mask-composite alpha cutout in .glass::after (00_shell.html:40 / tokens.css:162-163)',
});

/**
 * Standard CSS Color Level 4 named colors (148 entries, lowercase).
 */
export const CSS_NAMED_COLORS = Object.freeze(
  new Set([
    'aliceblue', 'antiquewhite', 'aqua', 'aquamarine', 'azure',
    'beige', 'bisque', 'black', 'blanchedalmond', 'blue',
    'blueviolet', 'brown', 'burlywood', 'cadetblue', 'chartreuse',
    'chocolate', 'coral', 'cornflowerblue', 'cornsilk', 'crimson',
    'cyan', 'darkblue', 'darkcyan', 'darkgoldenrod', 'darkgray',
    'darkgreen', 'darkgrey', 'darkkhaki', 'darkmagenta', 'darkolivegreen',
    'darkorange', 'darkorchid', 'darkred', 'darksalmon', 'darkseagreen',
    'darkslateblue', 'darkslategray', 'darkslategrey', 'darkturquoise', 'darkviolet',
    'deeppink', 'deepskyblue', 'dimgray', 'dimgrey', 'dodgerblue',
    'firebrick', 'floralwhite', 'forestgreen', 'fuchsia', 'gainsboro',
    'ghostwhite', 'gold', 'goldenrod', 'gray', 'green',
    'greenyellow', 'grey', 'honeydew', 'hotpink', 'indianred',
    'indigo', 'ivory', 'khaki', 'lavender', 'lavenderblush',
    'lawngreen', 'lemonchiffon', 'lightblue', 'lightcoral', 'lightcyan',
    'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightgrey', 'lightpink',
    'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray', 'lightslategrey',
    'lightsteelblue', 'lightyellow', 'lime', 'limegreen', 'linen',
    'magenta', 'maroon', 'mediumaquamarine', 'mediumblue', 'mediumorchid',
    'mediumpurple', 'mediumseagreen', 'mediumslateblue', 'mediumspringgreen', 'mediumturquoise',
    'mediumvioletred', 'midnightblue', 'mintcream', 'mistyrose', 'moccasin',
    'navajowhite', 'navy', 'oldlace', 'olive', 'olivedrab',
    'orange', 'orangered', 'orchid', 'palegoldenrod', 'palegreen',
    'paleturquoise', 'palevioletred', 'papayawhip', 'peachpuff', 'peru',
    'pink', 'plum', 'powderblue', 'purple', 'rebeccapurple',
    'red', 'rosybrown', 'royalblue', 'saddlebrown', 'salmon',
    'sandybrown', 'seagreen', 'seashell', 'sienna', 'silver',
    'skyblue', 'slateblue', 'slategray', 'slategrey', 'snow',
    'springgreen', 'steelblue', 'tan', 'teal', 'thistle',
    'tomato', 'turquoise', 'violet', 'wheat', 'white',
    'whitesmoke', 'yellow', 'yellowgreen',
  ]),
);

const COLOR_CAPABLE_CSS_PROPERTIES = new Set([
  'accent-color',
  'background',
  'background-color',
  'background-image',
  'border',
  'border-block',
  'border-block-color',
  'border-block-end',
  'border-block-end-color',
  'border-block-start',
  'border-block-start-color',
  'border-bottom',
  'border-bottom-color',
  'border-color',
  'border-inline',
  'border-inline-color',
  'border-inline-end',
  'border-inline-end-color',
  'border-inline-start',
  'border-inline-start-color',
  'border-left',
  'border-left-color',
  'border-right',
  'border-right-color',
  'border-top',
  'border-top-color',
  'box-shadow',
  'caret-color',
  'color',
  'column-rule',
  'column-rule-color',
  'fill',
  'filter',
  'flood-color',
  'lighting-color',
  'mask',
  'mask-image',
  'outline',
  'outline-color',
  'scrollbar-color',
  'stop-color',
  'stroke',
  'text-decoration',
  'text-decoration-color',
  'text-emphasis',
  'text-emphasis-color',
  'text-shadow',
  '-webkit-mask',
  '-webkit-mask-image',
  '-webkit-tap-highlight-color',
  '-webkit-text-fill-color',
  '-webkit-text-stroke',
  '-webkit-text-stroke-color',
]);

const MASK_CSS_PROPERTIES = new Set([
  'mask',
  'mask-image',
  '-webkit-mask',
  '-webkit-mask-image',
]);

const DURATION_CSS_PROPERTIES = new Set([
  'animation',
  'animation-delay',
  'animation-duration',
  'transition',
  'transition-delay',
  'transition-duration',
]);

/**
 * React CSSProperties keys whose numeric literals are unitless (NOT interpreted as `px`).
 */
const UNITLESS_CSS_PROPERTIES = new Set([
  'animation-iteration-count',
  'aspect-ratio',
  'border-image-outset',
  'border-image-slice',
  'border-image-width',
  'box-flex',
  'box-flex-group',
  'box-ordinal-group',
  'column-count',
  'columns',
  'fill-opacity',
  'flex',
  'flex-grow',
  'flex-negative',
  'flex-order',
  'flex-positive',
  'flex-shrink',
  'flood-opacity',
  'font-weight',
  'grid-area',
  'grid-column',
  'grid-column-end',
  'grid-column-span',
  'grid-column-start',
  'grid-row',
  'grid-row-end',
  'grid-row-span',
  'grid-row-start',
  'line-clamp',
  'line-height',
  'opacity',
  'order',
  'orphans',
  'scale',
  'stop-opacity',
  'stroke-miterlimit',
  'stroke-opacity',
  'tab-size',
  'widows',
  'z-index',
  'zoom',
  '-webkit-line-clamp',
]);

const JSX_COLOR_ATTRIBUTES = new Set([
  'color',
  'fill',
  'stroke',
  'stopColor',
  'floodColor',
  'lightingColor',
  'bgcolor',
  'bgColor',
]);

/**
 * Known prose-only documentation tables in `src/client/theme/dsw-mapping.ts`
 * whose string values are human-language rationales rather than CSS values.
 */
const DSW_MAPPING_DOC_EXPORTS = new Set([
  'DSW_TOKEN_WHITELIST',
  'DSW_SCOPED_CSS_OVERRIDES',
]);

const HEX_COLOR_RE = /(?<![A-Za-z0-9_/:.-])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![A-Za-z0-9_-])/g;
const COLOR_FUNC_RE = /(?<![A-Za-z0-9_-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/gi;
const NAMED_WORD_RE = /(?<![A-Za-z0-9_-])([A-Za-z]+)(?![A-Za-z0-9_-]|\s*\()/g;
const PX_VALUE_RE = /(?<![A-Za-z0-9_$.])(\d+(?:\.\d+)?|\.\d+)px(?![A-Za-z0-9_-])/gi;
const DURATION_VALUE_RE = /(?<![A-Za-z0-9_$.])(\d+(?:\.\d+)?|\.\d+)(ms|s)(?![A-Za-z0-9_-])/gi;
const CUSTOM_PROP_NAME_RE = /--[A-Za-z0-9_-]+/g;
const APSIS_DECL_RE = /(--apsis-[A-Za-z0-9_-]+)\s*:/g;
const APSIS_AT_PROPERTY_RE = /@property\s+(--apsis-[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g;
const APSIS_VAR_REF_RE = /var\(\s*(--apsis-[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g;
const CSS_DURATION_HINT_RE = /\b(?:transition|animation|ease|ease-in|ease-out|ease-in-out|cubic-bezier|linear|steps)\b/i;

function toPosixPath(value) {
  return value.split(sep).join('/');
}

function camelToKebab(name) {
  if (name.startsWith('--')) return name;
  let result = name.replace(/([A-Z])/g, '-$1').toLowerCase();
  if (
    result.startsWith('webkit-') ||
    result.startsWith('moz-') ||
    result.startsWith('ms-') ||
    result.startsWith('o-')
  ) {
    result = `-${result}`;
  }
  return result;
}

function isColorProperty(propName) {
  if (!propName) return false;
  const lower = propName.toLowerCase();
  return lower.startsWith('--') || COLOR_CAPABLE_CSS_PROPERTIES.has(lower);
}

function isMaskProperty(propName) {
  if (!propName) return false;
  return MASK_CSS_PROPERTIES.has(propName.toLowerCase());
}

function isDurationProperty(propName) {
  if (!propName) return false;
  const lower = propName.toLowerCase();
  return lower.startsWith('--') || DURATION_CSS_PROPERTIES.has(lower);
}

function isPixelNumericStyleProperty(cssPropName) {
  if (!cssPropName) return false;
  const lower = cssPropName.toLowerCase();
  if (lower.startsWith('--')) return false;
  return !UNITLESS_CSS_PROPERTIES.has(lower);
}

function computeLineStarts(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, lo - 1);
  return {
    line: lineIdx + 1,
    column: offset - lineStarts[lineIdx] + 1,
  };
}

function getLineSlice(source, lineStarts, lineNumber) {
  const start = lineStarts[lineNumber - 1] ?? 0;
  const rawEnd = lineNumber < lineStarts.length ? lineStarts[lineNumber] : source.length;
  return source.slice(start, rawEnd).replace(/\r?\n$/, '');
}

/**
 * Builds a `line -> reason` allowance map from extracted source comments and flags
 * any `apsis-token-allow` directive missing a non-empty reason.
 */
function buildAllowMap(file, source, lineStarts, comments, violations) {
  const lineCount = lineStarts.length;
  const commentsByLine = new Map();
  for (const c of comments) {
    for (let ln = c.startLine; ln <= c.endLine; ln += 1) {
      let arr = commentsByLine.get(ln);
      if (!arr) {
        arr = [];
        commentsByLine.set(ln, arr);
      }
      arr.push(c);
    }
  }

  function isLineCommentOnly(lineNumber) {
    const lineStart = lineStarts[lineNumber - 1];
    const lineEnd = lineNumber < lineStarts.length ? lineStarts[lineNumber] : source.length;
    const lineComments = commentsByLine.get(lineNumber) ?? [];
    let cursor = lineStart;
    for (const c of lineComments) {
      const segEnd = Math.max(cursor, Math.min(c.start, lineEnd));
      if (source.slice(cursor, segEnd).trim().length > 0) {
        return false;
      }
      cursor = Math.max(cursor, Math.min(c.end, lineEnd));
    }
    return source.slice(cursor, lineEnd).trim().length === 0;
  }

  function isLineBlank(lineNumber) {
    return getLineSlice(source, lineStarts, lineNumber).trim().length === 0;
  }

  const allowByLine = new Map();

  for (const c of comments) {
    let body = c.text;
    if (body.startsWith('/*')) {
      body = body.slice(2, body.endsWith('*/') ? -2 : undefined);
    } else if (body.startsWith('//')) {
      body = body.slice(2);
    }

    const directiveMatch = /\bapsis-token-allow\b([^\r\n]*)/.exec(body);
    if (!directiveMatch) continue;

    const tail = directiveMatch[1] ?? '';
    const colonMatch = /^\s*:\s*(.*)$/.exec(tail);
    const reason = colonMatch ? colonMatch[1].replace(/\*+\s*$/, '').trim() : '';

    if (!reason) {
      violations.push({
        file,
        line: c.startLine,
        column: c.startCol,
        kind: 'allow-missing-reason',
        value: 'apsis-token-allow',
        message: 'apsis-token-allow directive requires a non-empty reason after ":"',
      });
      continue;
    }

    const commentOnly = (() => {
      for (let ln = c.startLine; ln <= c.endLine; ln += 1) {
        if (!isLineCommentOnly(ln)) return false;
      }
      return true;
    })();

    if (!commentOnly) {
      for (let ln = c.startLine; ln <= c.endLine; ln += 1) {
        allowByLine.set(ln, { reason, directiveLine: c.startLine });
      }
    } else {
      // Standalone comment line(s): applies to the immediately following code line
      // without crossing blank lines.
      let targetLine = c.endLine + 1;
      while (targetLine <= lineCount && !isLineBlank(targetLine) && isLineCommentOnly(targetLine)) {
        targetLine += 1;
      }
      if (targetLine <= lineCount && !isLineBlank(targetLine)) {
        allowByLine.set(targetLine, { reason, directiveLine: c.startLine });
      }
    }
  }

  return allowByLine;
}

/**
 * Replaces `data:image/svg+xml...` URIs (and optionally CSS `url(...)` paths)
 * with spaces of identical length so character offsets stay exact.
 */
function stripIgnoredUris(text, { stripAllCssUrls = false } = {}) {
  const lower = text.toLowerCase();
  if (!lower.includes('url(') && !lower.includes('data:image/svg+xml')) {
    return text;
  }
  let out = '';
  let i = 0;

  while (i < text.length) {
    // Handle `url(...)`
    if (
      lower.startsWith('url(', i) &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(text[i - 1]))
    ) {
      const start = i;
      i += 4;
      while (i < text.length && /\s/.test(text[i])) i += 1;
      let quote = '';
      if (text[i] === '"' || text[i] === "'") {
        quote = text[i];
        i += 1;
      }
      const contentStart = i;
      if (quote) {
        while (i < text.length && text[i] !== quote) {
          if (text[i] === '\\' && i + 1 < text.length) {
            i += 2;
          } else {
            i += 1;
          }
        }
        if (i < text.length && text[i] === quote) i += 1;
        while (i < text.length && text[i] !== ')') i += 1;
        if (i < text.length && text[i] === ')') i += 1;
      } else {
        while (i < text.length && text[i] !== ')') {
          if (text[i] === '\\' && i + 1 < text.length) {
            i += 2;
          } else {
            i += 1;
          }
        }
        if (i < text.length && text[i] === ')') i += 1;
      }
      const rawUrlContent = text.slice(contentStart, i).trim().toLowerCase();
      const isSvgDataUri = rawUrlContent.startsWith('data:image/svg+xml');
      if (isSvgDataUri || stripAllCssUrls) {
        out += ' '.repeat(i - start);
      } else {
        out += text.slice(start, i);
      }
      continue;
    }

    // Handle bare `data:image/svg+xml...` inside TS/TSX strings
    if (lower.startsWith('data:image/svg+xml', i)) {
      const start = i;
      while (i < text.length && text[i] !== '"' && text[i] !== "'") {
        i += 1;
      }
      out += ' '.repeat(i - start);
      continue;
    }

    out += text[i];
    i += 1;
  }

  return out;
}

/**
 * Masks CSS quoted strings (`"..."`, `'...'`) and custom property identifiers (`--foo-bar`)
 * with spaces of identical length so line/column offsets stay exact.
 */
function maskCssStringsAndCustomProps(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === '\\' && i + 1 < text.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      if (i < text.length && text[i] === ch) i += 1;
      out += ' '.repeat(i - start);
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(CUSTOM_PROP_NAME_RE, (m) => ' '.repeat(m.length));
}

function recordFinding({
  file,
  line,
  column,
  kind,
  value,
  propertyName,
  message,
  allowInfo,
  violations,
  allowances,
}) {
  if (allowInfo) {
    allowances.push({
      file,
      line,
      column,
      kind,
      value,
      property: propertyName ?? undefined,
      reason: allowInfo.reason,
      directiveLine: allowInfo.directiveLine,
    });
    return;
  }
  violations.push({
    file,
    line,
    column,
    kind,
    value,
    property: propertyName ?? undefined,
    message,
  });
}

function scanValueSegment(rawValue, ctx) {
  const {
    file,
    baseOffset,
    lineStarts,
    propertyName,
    allowNamedColors,
    allowMaskBlack,
    checkDurations,
    isCssContext,
    fallbackAllowLine,
    allowByLine,
    violations,
    allowances,
  } = ctx;

  let cleaned = stripIgnoredUris(rawValue, { stripAllCssUrls: isCssContext });
  if (isCssContext) {
    cleaned = maskCssStringsAndCustomProps(cleaned);
  } else {
    cleaned = cleaned.replace(CUSTOM_PROP_NAME_RE, (m) => ' '.repeat(m.length));
  }

  function resolvePosAndAllow(matchIndex) {
    const absOffset = baseOffset + matchIndex;
    const { line, column } = offsetToLineCol(lineStarts, absOffset);
    const allowInfo =
      allowByLine.get(line) ??
      (fallbackAllowLine != null ? allowByLine.get(fallbackAllowLine) : undefined);
    return { line, column, allowInfo };
  }

  // 1. Hex colors
  HEX_COLOR_RE.lastIndex = 0;
  let m;
  while ((m = HEX_COLOR_RE.exec(cleaned)) !== null) {
    const rawHex = m[0];
    const lowerHex = rawHex.toLowerCase();
    if (allowMaskBlack && (lowerHex === '#000' || lowerHex === '#000000')) {
      continue;
    }
    const { line, column, allowInfo } = resolvePosAndAllow(m.index);
    recordFinding({
      file,
      line,
      column,
      kind: 'color',
      value: rawHex,
      propertyName,
      message: `Hardcoded hex color "${rawHex}" outside tokens.css`,
      allowInfo,
      violations,
      allowances,
    });
  }

  // 2. Functional colors (rgb/rgba/hsl/hsla/oklch/oklab/lch/lab/hwb/color)
  COLOR_FUNC_RE.lastIndex = 0;
  while ((m = COLOR_FUNC_RE.exec(cleaned)) !== null) {
    const fnName = m[1];
    const { line, column, allowInfo } = resolvePosAndAllow(m.index);
    recordFinding({
      file,
      line,
      column,
      kind: 'color',
      value: `${fnName}(...)`,
      propertyName,
      message: `Hardcoded color function "${fnName}(...)" outside tokens.css`,
      allowInfo,
      violations,
      allowances,
    });
  }

  // 3. CSS named colors (when inside a color-capable property/attribute context)
  if (allowNamedColors) {
    NAMED_WORD_RE.lastIndex = 0;
    while ((m = NAMED_WORD_RE.exec(cleaned)) !== null) {
      const word = m[1];
      const lower = word.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(TOKEN_COLOR_WHITELIST, lower)) {
        continue;
      }
      if (!CSS_NAMED_COLORS.has(lower)) {
        continue;
      }
      const { line, column, allowInfo } = resolvePosAndAllow(m.index);
      recordFinding({
        file,
        line,
        column,
        kind: 'color',
        value: word,
        propertyName,
        message: `Hardcoded named CSS color "${word}" outside tokens.css`,
        allowInfo,
        violations,
        allowances,
      });
    }
  }

  // 4. Hardcoded `px` values
  PX_VALUE_RE.lastIndex = 0;
  while ((m = PX_VALUE_RE.exec(cleaned)) !== null) {
    const rawPx = m[0];
    const num = Number.parseFloat(m[1]);
    const canonical = `${num}px`;
    if (Object.prototype.hasOwnProperty.call(TOKEN_PX_WHITELIST, canonical)) {
      continue;
    }
    const { line, column, allowInfo } = resolvePosAndAllow(m.index);
    recordFinding({
      file,
      line,
      column,
      kind: 'px',
      value: rawPx,
      propertyName,
      message: `Hardcoded pixel value "${rawPx}" outside tokens.css and TOKEN_PX_WHITELIST`,
      allowInfo,
      violations,
      allowances,
    });
  }

  // 5. Hardcoded durations (`ms` / `s`)
  if (checkDurations) {
    DURATION_VALUE_RE.lastIndex = 0;
    while ((m = DURATION_VALUE_RE.exec(cleaned)) !== null) {
      const rawDur = m[0];
      const num = Number.parseFloat(m[1]);
      const unit = m[2].toLowerCase();
      const canonical = `${num}${unit}`;
      if (Object.prototype.hasOwnProperty.call(TOKEN_DURATION_WHITELIST, canonical)) {
        continue;
      }
      const { line, column, allowInfo } = resolvePosAndAllow(m.index);
      recordFinding({
        file,
        line,
        column,
        kind: 'duration',
        value: rawDur,
        propertyName,
        message: `Hardcoded duration "${rawDur}" outside var(--apsis-dur-*)`,
        allowInfo,
        violations,
        allowances,
      });
    }
  }
}

/**
 * Extracts all CSS block comments (`/* ... *\/`) while ignoring comment-like sequences
 * inside quoted strings, and returns a comment-blanked shadow string of identical length.
 */
function stripCssComments(source, lineStarts) {
  const comments = [];
  let blanked = '';
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const start = i;
      i += 1;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\' && i + 1 < source.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      if (i < source.length && source[i] === ch) i += 1;
      blanked += source.slice(start, i);
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i += 1;
      }
      if (i < source.length) i += 2;
      const text = source.slice(start, i);
      const startPos = offsetToLineCol(lineStarts, start);
      const endPos = offsetToLineCol(lineStarts, Math.max(start, i - 1));
      comments.push({
        start,
        end: i,
        startLine: startPos.line,
        startCol: startPos.column,
        endLine: endPos.line,
        text,
      });
      blanked += text.replace(/[^\r\n]/g, ' ');
      continue;
    }

    blanked += ch;
    i += 1;
  }

  return { comments, blanked };
}

function findTopLevelColon(segment) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < segment.length && segment[i] !== ch) {
        if (segment[i] === '\\' && i + 1 < segment.length) i += 2;
        else i += 1;
      }
      if (i < segment.length) i += 1;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ':' && parenDepth === 0 && bracketDepth === 0) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Audits a CSS / CSS Module file.
 */
function auditCssSource(file, source, options = {}) {
  const { declaredApsisTokens = null } = options;
  const lineStarts = computeLineStarts(source);
  const violations = [];
  const allowances = [];

  const { comments, blanked } = stripCssComments(source, lineStarts);
  const allowByLine = buildAllowMap(file, source, lineStarts, comments, violations);

  if (declaredApsisTokens instanceof Set) {
    APSIS_VAR_REF_RE.lastIndex = 0;
    let varMatch;
    while ((varMatch = APSIS_VAR_REF_RE.exec(blanked)) !== null) {
      const tokenName = varMatch[1];
      if (declaredApsisTokens.has(tokenName)) continue;
      const tokenOffset = varMatch.index + varMatch[0].lastIndexOf(tokenName);
      const { line, column } = offsetToLineCol(lineStarts, tokenOffset);
      const allowInfo = allowByLine.get(line);
      recordFinding({
        file,
        line,
        column,
        kind: 'undefined-token',
        value: tokenName,
        propertyName: 'var()',
        message: `Undefined CSS custom property "${tokenName}" not declared in tokens.css or runtime style injections`,
        allowInfo,
        violations,
        allowances,
      });
    }
  }

  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let stmtStart = 0;
  let braceDepth = 0;

  function flushStatement(endIdx, terminator) {
    const rawStmt = blanked.slice(stmtStart, endIdx);
    const trimmed = rawStmt.trim();
    if (!trimmed) return;

    const leadingWs = rawStmt.length - rawStmt.trimStart().length;
    const contentStart = stmtStart + leadingWs;

    if (terminator === '{') {
      // At-rule prelude (`@media`, `@supports`, `@container`) may contain `px`/colors.
      if (trimmed.startsWith('@')) {
        const atNameMatch = /^@([A-Za-z-]+)/.exec(trimmed);
        const atName = atNameMatch ? atNameMatch[1].toLowerCase() : '';
        if (atName === 'media' || atName === 'supports' || atName === 'container') {
          const preludeLine = offsetToLineCol(lineStarts, contentStart).line;
          scanValueSegment(trimmed, {
            file,
            baseOffset: contentStart,
            lineStarts,
            propertyName: `@${atName}`,
            allowNamedColors: false,
            allowMaskBlack: false,
            checkDurations: false,
            isCssContext: true,
            fallbackAllowLine: preludeLine,
            allowByLine,
            violations,
            allowances,
          });
        }
      }
      return;
    }

    // Ignore top-level `@layer a, b, c;`, `@import`, `@charset`, etc.
    if (trimmed.startsWith('@')) {
      return;
    }

    // Declaration inside a rule / block
    if (braceDepth > 0) {
      const colonIdx = findTopLevelColon(rawStmt);
      if (colonIdx === -1) return;
      const propertyName = rawStmt.slice(0, colonIdx).trim().toLowerCase();
      if (!propertyName) return;

      const valueStart = stmtStart + colonIdx + 1;
      const valueText = blanked.slice(valueStart, endIdx);
      const declLine = offsetToLineCol(lineStarts, contentStart).line;

      scanValueSegment(valueText, {
        file,
        baseOffset: valueStart,
        lineStarts,
        propertyName,
        allowNamedColors: isColorProperty(propertyName),
        allowMaskBlack: isMaskProperty(propertyName),
        checkDurations: true,
        isCssContext: true,
        fallbackAllowLine: declLine,
        allowByLine,
        violations,
        allowances,
      });
    }
  }

  while (i < blanked.length) {
    const ch = blanked[i];
    if (ch === '"' || ch === "'") {
      i += 1;
      while (i < blanked.length && blanked[i] !== ch) {
        if (blanked[i] === '\\' && i + 1 < blanked.length) i += 2;
        else i += 1;
      }
      if (i < blanked.length) i += 1;
      continue;
    }

    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === '{') {
        flushStatement(i, '{');
        braceDepth += 1;
        stmtStart = i + 1;
        i += 1;
        continue;
      }
      if (ch === ';') {
        flushStatement(i, ';');
        stmtStart = i + 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        flushStatement(i, '}');
        braceDepth = Math.max(0, braceDepth - 1);
        stmtStart = i + 1;
        i += 1;
        continue;
      }
    }

    i += 1;
  }

  return { violations, allowances };
}

function extractTsComments(source, lineStarts, isJsx) {
  const comments = [];
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    isJsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
    source,
  );
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const start = scanner.getTokenStart();
      const end = scanner.getTextPos();
      const text = source.slice(start, end);
      const startPos = offsetToLineCol(lineStarts, start);
      const endPos = offsetToLineCol(lineStarts, Math.max(start, end - 1));
      comments.push({
        start,
        end,
        startLine: startPos.line,
        startCol: startPos.column,
        endLine: endPos.line,
        text,
      });
    }
    token = scanner.scan();
  }
  return comments;
}

function getStaticPropName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function getStaticNumericValue(node) {
  if (ts.isNumericLiteral(node)) {
    return Number.parseFloat(node.text);
  }
  if (
    ts.isPrefixUnaryExpression(node) &&
    (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(node.operand)
  ) {
    const val = Number.parseFloat(node.operand.text);
    return node.operator === ts.SyntaxKind.MinusToken ? -val : val;
  }
  return null;
}

function isCssPropertiesTypeNode(typeNode, sourceFile) {
  if (!typeNode) return false;
  const text = typeNode.getText(sourceFile);
  return /\bCSSProperties\b/.test(text);
}

function isStyleObjectLiteral(objNode, sourceFile) {
  let cur = objNode.parent;
  while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur))) {
    if ((ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) && isCssPropertiesTypeNode(cur.type, sourceFile)) {
      return true;
    }
    cur = cur.parent;
  }
  if (cur && ts.isJsxExpression(cur) && cur.parent && ts.isJsxAttribute(cur.parent)) {
    const attrName = cur.parent.name.getText(sourceFile);
    if (attrName === 'style') return true;
  }
  if (cur && ts.isVariableDeclaration(cur) && isCssPropertiesTypeNode(cur.type, sourceFile)) {
    return true;
  }
  return false;
}

function extractCssTextFromTemplate(node, source, sourceFile) {
  if (ts.isNoSubstitutionTemplateLiteral(node)) {
    const rawStart = node.getStart(sourceFile) + 1;
    const rawEnd = node.getEnd() - 1;
    return { text: source.slice(rawStart, rawEnd), baseOffset: rawStart };
  }
  if (ts.isTemplateExpression(node)) {
    const rawStart = node.getStart(sourceFile) + 1;
    const rawEnd = node.getEnd() - 1;
    // Mask each `${...}` interpolation span (using exact TemplateHead/Middle end -> TemplateMiddle/Tail start)
    // with identifier-like `_` characters of identical length so dynamic expressions like `${ width }px`
    // never match hardcoded `<digits>px`, while preserving exact byte offsets for static chunks.
    const chars = source.slice(rawStart, rawEnd).split('');
    for (let idx = 0; idx < node.templateSpans.length; idx += 1) {
      const span = node.templateSpans[idx];
      const prevPart = idx === 0 ? node.head : node.templateSpans[idx - 1].literal;
      const openIdx = Math.max(0, prevPart.getEnd() - 2 - rawStart);
      const closeIdx = Math.min(chars.length, span.literal.getStart(sourceFile) + 1 - rawStart);
      for (let k = openIdx; k < closeIdx; k += 1) {
        if (chars[k] !== '\n' && chars[k] !== '\r') {
          chars[k] = '_';
        }
      }
    }
    return { text: chars.join(''), baseOffset: rawStart };
  }
  return null;
}

function isDomStyleMemberExpression(expr) {
  if (!ts.isPropertyAccessExpression(expr)) return false;
  if (ts.isIdentifier(expr.expression)) {
    return expr.expression.text === 'style';
  }
  if (ts.isPropertyAccessExpression(expr.expression)) {
    return expr.expression.name.text === 'style';
  }
  return false;
}

/**
 * Audits a TypeScript / TSX file using the TypeScript AST.
 */
function auditTsSource(file, source) {
  const isJsx = file.endsWith('.tsx');
  const lineStarts = computeLineStarts(source);
  const violations = [];
  const allowances = [];

  const comments = extractTsComments(source, lineStarts, isJsx);
  const allowByLine = buildAllowMap(file, source, lineStarts, comments, violations);

  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const isDswMappingFile = file === 'src/client/theme/dsw-mapping.ts';

  function scanStringOrTemplateNode(node, styleCtx) {
    let text = null;
    let baseOffset = 0;

    if (ts.isStringLiteral(node)) {
      const start = node.getStart(sourceFile) + 1;
      const end = node.getEnd() - 1;
      text = source.slice(start, end);
      baseOffset = start;
    } else if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const extracted = extractCssTextFromTemplate(node, source, sourceFile);
      if (extracted) {
        text = extracted.text;
        baseOffset = extracted.baseOffset;
      }
    }

    if (text === null) return;

    const nodeLine = offsetToLineCol(lineStarts, node.getStart(sourceFile)).line;
    const fallbackAllowLine = styleCtx.fallbackAllowLine ?? nodeLine;

    // Special case: inline CSS blocks (e.g. `el.style.cssText = '...'` or raw CSS text strings
    // containing declarations like `background: #fff; padding: 14px;`).
    if (styleCtx.treatAsCssText) {
      const wrapped = `{${text}}`;
      const nested = auditCssSource(file, wrapped);
      const nestedLineStarts = computeLineStarts(wrapped);
      for (const v of nested.violations) {
        // Re-map nested line/col relative to outer file
        const relOffset = (nestedLineStarts[v.line - 1] ?? 0) + (v.column - 1) - 1;
        const abs = offsetToLineCol(lineStarts, baseOffset + Math.max(0, relOffset));
        const allowInfo =
          allowByLine.get(abs.line) ?? allowByLine.get(fallbackAllowLine);
        recordFinding({
          file,
          line: abs.line,
          column: abs.column,
          kind: v.kind,
          value: v.value,
          propertyName: v.property,
          message: v.message,
          allowInfo,
          violations,
          allowances,
        });
      }
      return;
    }

    const checkDurations =
      styleCtx.checkDurations ||
      CSS_DURATION_HINT_RE.test(text);

    scanValueSegment(text, {
      file,
      baseOffset,
      lineStarts,
      propertyName: styleCtx.propertyName,
      allowNamedColors: styleCtx.allowNamedColors,
      allowMaskBlack: styleCtx.allowMaskBlack,
      checkDurations,
      isCssContext: false,
      fallbackAllowLine,
      allowByLine,
      violations,
      allowances,
    });
  }

  function scanNumericStyleLiteral(node, cssPropName, fallbackAllowLine) {
    if (!isPixelNumericStyleProperty(cssPropName)) return;
    const num = getStaticNumericValue(node);
    if (num === null) return;
    const canonical = `${Math.abs(num)}px`;
    if (Object.prototype.hasOwnProperty.call(TOKEN_PX_WHITELIST, canonical)) {
      return;
    }
    const { line, column } = offsetToLineCol(lineStarts, node.getStart(sourceFile));
    const allowInfo = allowByLine.get(line) ?? allowByLine.get(fallbackAllowLine);
    recordFinding({
      file,
      line,
      column,
      kind: 'px',
      value: `${num} (px)`,
      propertyName: cssPropName,
      message: `Hardcoded numeric pixel style "${cssPropName}: ${num}" outside tokens.css and TOKEN_PX_WHITELIST`,
      allowInfo,
      violations,
      allowances,
    });
  }

  function visitStyleValueExpr(expr, styleCtx, inStyleObj) {
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isSatisfiesExpression(expr) ||
      ts.isNonNullExpression(expr)
    ) {
      visitStyleValueExpr(expr.expression, styleCtx, inStyleObj);
      return;
    }

    if (ts.isConditionalExpression(expr)) {
      visit(expr.condition, false);
      visitStyleValueExpr(expr.whenTrue, styleCtx, inStyleObj);
      visitStyleValueExpr(expr.whenFalse, styleCtx, inStyleObj);
      return;
    }

    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    ) {
      if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        visit(expr.left, false);
        visitStyleValueExpr(expr.right, styleCtx, inStyleObj);
      } else {
        visitStyleValueExpr(expr.left, styleCtx, inStyleObj);
        visitStyleValueExpr(expr.right, styleCtx, inStyleObj);
      }
      return;
    }

    if (
      ts.isStringLiteral(expr) ||
      ts.isNoSubstitutionTemplateLiteral(expr) ||
      ts.isTemplateExpression(expr)
    ) {
      scanStringOrTemplateNode(expr, styleCtx);
      if (ts.isTemplateExpression(expr)) {
        for (const span of expr.templateSpans) {
          visit(span.expression, inStyleObj);
        }
      }
      return;
    }

    if (styleCtx.checkNumericPx && styleCtx.propertyName && getStaticNumericValue(expr) !== null) {
      scanNumericStyleLiteral(expr, styleCtx.propertyName, styleCtx.fallbackAllowLine);
      return;
    }

    visit(expr, inStyleObj);
  }

  function visit(node, inStyleObj = false) {
    // Skip type-only nodes and module specifiers
    if (ts.isTypeNode(node)) return;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier
    ) {
      return;
    }

    // Skip documentation-only rationale tables in `src/client/theme/dsw-mapping.ts`
    if (
      isDswMappingFile &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      DSW_MAPPING_DOC_EXPORTS.has(node.name.text)
    ) {
      return;
    }

    // Object literal: detect JSX `style={{ ... }}` / `CSSProperties`
    if (ts.isObjectLiteralExpression(node)) {
      const nextInStyleObj = inStyleObj || isStyleObjectLiteral(node, sourceFile);
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const rawKey = getStaticPropName(prop.name);
          const cssPropName = rawKey ? camelToKebab(rawKey) : null;
          const propLine = offsetToLineCol(lineStarts, prop.getStart(sourceFile)).line;
          const isCustomProp = Boolean(rawKey && rawKey.startsWith('--'));
          const isStyleProp =
            nextInStyleObj ||
            isCustomProp ||
            (cssPropName !== null &&
              (COLOR_CAPABLE_CSS_PROPERTIES.has(cssPropName) ||
                DURATION_CSS_PROPERTIES.has(cssPropName)));

          visitStyleValueExpr(
            prop.initializer,
            {
              propertyName: cssPropName ?? rawKey,
              allowNamedColors: isStyleProp && isColorProperty(cssPropName),
              allowMaskBlack: isStyleProp && isMaskProperty(cssPropName),
              checkDurations: nextInStyleObj || isDurationProperty(cssPropName),
              checkNumericPx: nextInStyleObj && Boolean(cssPropName),
              treatAsCssText: false,
              fallbackAllowLine: propLine,
            },
            nextInStyleObj,
          );
          continue;
        }
        visit(prop, nextInStyleObj);
      }
      return;
    }

    // JSX color attributes (`<svg fill="#ff0000" stroke="white" />`)
    if (ts.isJsxAttribute(node) && node.initializer) {
      const attrName = node.name.getText(sourceFile);
      if (JSX_COLOR_ATTRIBUTES.has(attrName)) {
        const attrLine = offsetToLineCol(lineStarts, node.getStart(sourceFile)).line;
        const cssPropName = camelToKebab(attrName);
        const attrCtx = {
          propertyName: cssPropName,
          allowNamedColors: true,
          allowMaskBlack: false,
          checkDurations: false,
          checkNumericPx: false,
          treatAsCssText: false,
          fallbackAllowLine: attrLine,
        };
        if (ts.isStringLiteral(node.initializer)) {
          scanStringOrTemplateNode(node.initializer, attrCtx);
          return;
        }
        if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          visitStyleValueExpr(node.initializer.expression, attrCtx, false);
          return;
        }
      }
    }

    // Direct DOM `el.style.<prop> = value`
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isDomStyleMemberExpression(node.left)
    ) {
      const propName = node.left.name.text;
      const cssPropName = camelToKebab(propName);
      const stmtLine = offsetToLineCol(lineStarts, node.getStart(sourceFile)).line;
      visitStyleValueExpr(
        node.right,
        {
          propertyName: cssPropName,
          allowNamedColors: isColorProperty(cssPropName),
          allowMaskBlack: isMaskProperty(cssPropName),
          checkDurations: true,
          checkNumericPx: false,
          treatAsCssText: propName === 'cssText',
          fallbackAllowLine: stmtLine,
        },
        false,
      );
      return;
    }

    // Direct DOM `el.style.setProperty(prop, value)`
    if (
      ts.isCallExpression(node) &&
      isDomStyleMemberExpression(node.expression) &&
      node.expression.name.text === 'setProperty' &&
      node.arguments.length >= 2
    ) {
      const propArg = node.arguments[0];
      const valArg = node.arguments[1];
      const cssPropName = ts.isStringLiteral(propArg) ? propArg.text.toLowerCase() : null;
      const callLine = offsetToLineCol(lineStarts, node.getStart(sourceFile)).line;
      visitStyleValueExpr(
        valArg,
        {
          propertyName: cssPropName ?? 'style.setProperty',
          allowNamedColors: cssPropName ? isColorProperty(cssPropName) : true,
          allowMaskBlack: cssPropName ? isMaskProperty(cssPropName) : false,
          checkDurations: true,
          checkNumericPx: false,
          treatAsCssText: false,
          fallbackAllowLine: callLine,
        },
        false,
      );
      return;
    }

    // Any other runtime string / template literal
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateExpression(node)
    ) {
      scanStringOrTemplateNode(node, {
        propertyName: null,
        allowNamedColors: false,
        allowMaskBlack: false,
        checkDurations: false,
        treatAsCssText: false,
        fallbackAllowLine: null,
      });
      if (ts.isTemplateExpression(node)) {
        for (const span of node.templateSpans) {
          visit(span.expression, inStyleObj);
        }
      }
      return;
    }

    ts.forEachChild(node, (child) => visit(child, inStyleObj));
  }

  visit(sourceFile, false);
  return { violations, allowances };
}

/**
 * Audits a single file's source text based on its relative path (`*.css` or `*.ts`/`*.tsx`).
 */
export function auditSourceFile(relativePosixPath, source, options = {}) {
  const lower = relativePosixPath.toLowerCase();
  if (lower.endsWith('.css')) {
    return auditCssSource(relativePosixPath, source, options);
  }
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) {
    return auditTsSource(relativePosixPath, source);
  }
  return { violations: [], allowances: [] };
}

function collectCssDeclaredApsisTokens(cssSource, outSet) {
  const lineStarts = computeLineStarts(cssSource);
  const { blanked } = stripCssComments(cssSource, lineStarts);
  APSIS_DECL_RE.lastIndex = 0;
  let m;
  while ((m = APSIS_DECL_RE.exec(blanked)) !== null) {
    outSet.add(m[1]);
  }
  APSIS_AT_PROPERTY_RE.lastIndex = 0;
  while ((m = APSIS_AT_PROPERTY_RE.exec(blanked)) !== null) {
    outSet.add(m[1]);
  }
}

function collectTsInjectedApsisTokens(file, source, outSet) {
  if (!source.includes('--apsis-')) return;
  const isJsx = file.endsWith('.tsx');
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    isJsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  function visit(node) {
    if (ts.isTypeNode(node)) return;
    if (ts.isPropertyAssignment(node)) {
      const key = getStaticPropName(node.name);
      if (key && key.startsWith('--apsis-')) {
        outSet.add(key);
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isElementAccessExpression(node.left) &&
      ts.isStringLiteral(node.left.argumentExpression) &&
      node.left.argumentExpression.text.startsWith('--apsis-')
    ) {
      outSet.add(node.left.argumentExpression.text);
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'setProperty' &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.startsWith('--apsis-')
    ) {
      outSet.add(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
}

function shouldAuditFile(relativePosixPath) {
  const lower = relativePosixPath.toLowerCase();
  if (lower === 'src/styles/tokens.css') return false;
  if (lower.endsWith('.d.ts')) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(lower)) return false;

  const ext = extname(lower);
  return ext === '.css' || ext === '.ts' || ext === '.tsx';
}

function collectSourceFiles(rootDir, currentDir, acc) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(rootDir, fullPath, acc);
    } else if (entry.isFile()) {
      const rel = toPosixPath(relative(rootDir, fullPath));
      if (shouldAuditFile(rel)) {
        acc.push({ fullPath, rel });
      }
    }
  }
}

/**
 * Audits `<rootDir>/src/` for hardcoded visual values outside `tokens.css`.
 *
 * @param {string} [rootDir] Package root directory (defaults to `packages/ui-shell`).
 * @returns {{
 *   ok: boolean,
 *   rootDir: string,
 *   scannedFiles: string[],
 *   violations: Array<{ file: string, line: number, column: number, kind: string, value: string, property?: string, message: string }>,
 *   allowances: Array<{ file: string, line: number, column: number, kind: string, value: string, property?: string, reason: string, directiveLine: number }>,
 * }}
 */
export function auditUiShellTokens(rootDir = DEFAULT_PACKAGE_ROOT) {
  const resolvedRoot = resolve(rootDir);
  const srcDir = join(resolvedRoot, 'src');
  if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) {
    throw new Error(`Expected source directory not found: ${srcDir}`);
  }

  const files = [];
  collectSourceFiles(resolvedRoot, srcDir, files);

  const fileContents = files.map((entry) => ({
    ...entry,
    source: readFileSync(entry.fullPath, 'utf8'),
  }));

  let declaredApsisTokens = null;
  const tokensCssPath = join(srcDir, 'styles', 'tokens.css');
  if (existsSync(tokensCssPath) && statSync(tokensCssPath).isFile()) {
    declaredApsisTokens = new Set();
    collectCssDeclaredApsisTokens(readFileSync(tokensCssPath, 'utf8'), declaredApsisTokens);
    for (const { rel, source } of fileContents) {
      const lower = rel.toLowerCase();
      if (lower.endsWith('.css')) {
        collectCssDeclaredApsisTokens(source, declaredApsisTokens);
      } else if (lower.endsWith('.ts') || lower.endsWith('.tsx')) {
        collectTsInjectedApsisTokens(rel, source, declaredApsisTokens);
      }
    }
  }

  const violations = [];
  const allowances = [];

  for (const { rel, source } of fileContents) {
    const result = auditSourceFile(rel, source, { declaredApsisTokens });
    violations.push(...result.violations);
    allowances.push(...result.allowances);
  }

  return {
    ok: violations.length === 0,
    rootDir: resolvedRoot,
    scannedFiles: files.map((f) => f.rel),
    violations,
    allowances,
  };
}

/**
 * Formats an audit result into a human-readable CLI report.
 */
export function formatAuditReport(result) {
  const lines = [];
  if (result.ok) {
    lines.push(
      `[check-tokens] PASS: scanned ${result.scannedFiles.length} file(s), 0 violations` +
        (result.allowances.length > 0 ? ` (${result.allowances.length} audited allowance(s))` : '') +
        '.',
    );
  } else {
    lines.push(
      `[check-tokens] FAIL: found ${result.violations.length} violation(s) across ${result.scannedFiles.length} file(s):`,
    );
    for (const v of result.violations) {
      const propNote = v.property ? ` [${v.property}]` : '';
      lines.push(`  - ${v.file}:${v.line}:${v.column} (${v.kind}${propNote}) ${v.message}`);
    }
  }
  return lines.join('\n');
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  const argvPath = resolve(process.argv[1]);
  if (process.platform === 'win32') {
    return argvPath.toLowerCase() === __filename.toLowerCase();
  }
  return argvPath === __filename;
}

function runCli(argv) {
  let rootDir = DEFAULT_PACKAGE_ROOT;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      jsonOutput = true;
    } else if (arg.startsWith('--root=')) {
      rootDir = arg.slice('--root='.length);
    } else if (arg === '--root' && argv[i + 1]) {
      rootDir = argv[i + 1];
      i += 1;
    } else if (!arg.startsWith('-')) {
      rootDir = arg;
    }
  }

  const result = auditUiShellTokens(rootDir);
  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatAuditReport(result));
  }
  if (!result.ok) {
    process.exitCode = 1;
  }
}

if (isDirectCliRun()) {
  runCli(process.argv.slice(2));
}
