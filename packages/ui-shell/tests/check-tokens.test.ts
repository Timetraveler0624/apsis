import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  auditUiShellTokens,
  CSS_NAMED_COLORS,
  formatAuditReport,
  TOKEN_COLOR_WHITELIST,
  TOKEN_DURATION_WHITELIST,
  TOKEN_PX_WHITELIST,
} from '../scripts/check-tokens.mjs';

const __filename = fileURLToPath(import.meta.url);
const CHECK_TOKENS_SCRIPT = resolve(__filename, '..', '..', 'scripts', 'check-tokens.mjs');

const tempDirs = [];

function createFixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'apsis-check-tokens-'));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(root, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('check-tokens.mjs — visual-value token-hygiene auditor (synthetic fixtures)', () => {
  it('exports documented whitelists with non-empty reasons', () => {
    for (const [key, reason] of Object.entries(TOKEN_PX_WHITELIST)) {
      expect(key).toMatch(/^\d+px$/);
      expect(reason.trim().length).toBeGreaterThan(0);
    }
    expect(Object.keys(TOKEN_PX_WHITELIST)).toEqual(
      expect.arrayContaining(['0px', '1px', '2px', '8px', '16px', '160px', '300px', '768px']),
    );
    expect(TOKEN_PX_WHITELIST['0.5px']).toBeUndefined();

    expect(Object.keys(TOKEN_DURATION_WHITELIST)).toEqual(['0ms', '0s']);
    expect(Object.keys(TOKEN_COLOR_WHITELIST)).toEqual(
      expect.arrayContaining(['transparent', 'currentcolor', 'inherit', 'none', 'mask:#000']),
    );
    expect(CSS_NAMED_COLORS.size).toBe(148);
  });

  it('passes a clean fixture using tokens, documented whitelists, grain SVG, glass mask, and dsw-mapping', () => {
    const root = createFixture({
      'src/styles/tokens.css': `
        :root {
          --apsis-p-base: #2e3440;
          --apsis-p-far-cool: rgba(136, 192, 208, .07);
          --apsis-canvas: #2e3440;
          --apsis-text: #ebe9e3;
          --apsis-far-grain: .05;
          --apsis-line-width: 1px;
          --apsis-glass-edge: linear-gradient(155deg, #fff, transparent);
          --apsis-surface-1: #323947;
          --apsis-line-3: rgba(255, 255, 255, .16);
          --apsis-ease-out: cubic-bezier(.22, 1, .36, 1);
          --apsis-font-sans: sans-serif;
          --apsis-space-3: 12px;
          --apsis-dur-slow: 420ms;
        }
      `,
      'src/client/css-modules.d.ts': `
        declare module '*.module.css' {
          const classes: Record<string, string>;
          export default classes;
        }
      `,
      'src/client/shell/ApsisShellFrame.module.css': `
        @layer apsis-base {
          .app {
            background: var(--apsis-canvas);
            color: var(--apsis-text);
            margin: 0;
            padding: 0px;
          }
          .farGrain {
            opacity: var(--apsis-far-grain);
            mix-blend-mode: overlay;
            background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>");
            background-size: 160px 160px;
          }
          .glass::after {
            padding: var(--apsis-line-width);
            background: var(--apsis-glass-edge);
            -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
            mask: linear-gradient(#000000 0 0) content-box, linear-gradient(#000 0 0);
            -webkit-mask-composite: xor;
            mask-composite: exclude;
          }
          @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
            .glass {
              background: var(--apsis-surface-1);
            }
          }
          .dragHitzone {
            width: 8px;
            border-color: transparent;
          }
          .dragLine {
            width: 2px;
            background: var(--apsis-line-3);
          }
          .panel {
            min-width: 300px;
            transition: width var(--apsis-dur-slow) var(--apsis-ease-out);
          }
          .floatEnter {
            transform: translateX(16px);
          }
          .floatShift {
            transform: translateX(-16px);
          }
          @media (max-width: 768px) {
            .drawer {
              border-color: currentColor;
            }
          }
          @media (prefers-reduced-motion: reduce) {
            .panel {
              transition-duration: 0ms;
              animation-duration: 0s;
            }
          }
          /* Selectors and non-color values should never false-positive */
          #app .red-badge[data-theme="blue-hour"] {
            content: "white 14px 200ms";
            font-family: "Snow", var(--apsis-font-sans);
            transform: scale(tan(45deg));
            outline: none;
            color: inherit;
          }
        }
      `,
      'src/client/theme/dsw-mapping.ts': `
        // Comments mentioning #2e3440, 14px, 240ms are ignored
        export const DSW_TOKEN_MAPPINGS = {
          '--dsw-alias-bg-base': 'var(--apsis-canvas)',
          '--dsw-alias-button-primary-hover': 'color-mix(in srgb, var(--apsis-warm) 88%, var(--apsis-text))',
          '--dsw-specific-bubble': 'transparent',
          '--dsw-corner-shape': 'round',
        } as const;

        export const DSW_TOKEN_WHITELIST = {
          '--dsw-static-red-500': '沿用宿主值：静态色板 #ef4444 与 0.5px 边线及 300ms 过渡',
        } as const;

        export const DSW_SCOPED_CSS_OVERRIDES = {
          '--dsw-elevation-stroke': '由 host-overrides.css 将 0.5px 覆写为 --apsis-line-width',
        } as const;
      `,
      'src/client/shell/ApsisShellFrame.tsx': `
        import React from 'react';
        export function Demo({ x, y, size, blur, opacity }: { x: number; y: number; size: number; blur: number; opacity: number }) {
          return (
            <div style={{ left: \`\${x}%\`, top: \`\${y}%\`, width: \`\${size}px\`, minWidth: 300, margin: 0, opacity, zIndex: 10, flex: 1, lineHeight: 1.6, fontWeight: 500, filter: \`blur(\${blur}px)\`, background: 'radial-gradient(circle, var(--apsis-far-bokeh-1) 0%, transparent 72%)' }}>
              <svg stroke="currentColor" fill="none" viewBox="0 0 24 24" />
            </div>
          );
        }
      `,
      'src/fonts-route.ts': `
        export const HEADERS = {
          'content-type': 'font/woff2',
          'cache-control': 'public, max-age=31536000, immutable',
          'x-note': 'Timed out after 5s on dark theme',
        };
        export function syncDom(html: HTMLElement, body: HTMLElement, size: number) {
          html.style.colorScheme = 'dark';
          body.style.setProperty('--dsh-content-font-size', \`\${size}px\`);
        }
      `,
    });

    const result = auditUiShellTokens(root);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.scannedFiles).not.toContain('src/styles/tokens.css');
    expect(result.scannedFiles).not.toContain('src/client/css-modules.d.ts');
    expect(result.scannedFiles).toContain('src/client/shell/ApsisShellFrame.module.css');
    expect(result.scannedFiles).toContain('src/client/theme/dsw-mapping.ts');
  });

  it('catches hardcoded colors across CSS and TS/TSX, including #000 outside mask properties', () => {
    const root = createFixture({
      'src/styles/bad-colors.css': `
        .a {
          color: #ebe9e3;
          background: rgba(12, 14, 17, 0.72);
          border-color: hsl(210 20% 50%);
          outline-color: oklch(0.7 0.1 240);
          box-shadow: 0 1px 2px rgb(0 0 0 / 0.2);
          fill: white;
          stroke: rebeccapurple;
          background-image: linear-gradient(#000 0 0), url("data:image/svg+xml;utf8,<svg/>"), linear-gradient(#ff0000 0 0);
        }
      `,
      'src/client/bad-colors.tsx': `
        import React from 'react';
        export function Bad({ el }: { el: HTMLElement }) {
          el.style.color = 'tomato';
          el.style.setProperty('--x', '#123456');
          return (
            <div style={{ backgroundColor: 'black', border: '1px solid #abcdef', boxShadow: '0 2px 8px hsla(0, 0%, 0%, 0.5)' }}>
              <svg fill="#ff00aa" stroke="white" />
            </div>
          );
        }
      `,
      'src/client/theme/dsw-mapping.ts': `
        export const DSW_TOKEN_MAPPINGS = {
          '--dsw-bad-hex': '#2e3440',
          '--dsw-bad-named': 'slategray',
        } as const;
      `,
    });

    const result = auditUiShellTokens(root);
    expect(result.ok).toBe(false);

    const colorViolations = result.violations.filter((v) => v.kind === 'color');
    const values = colorViolations.map((v) => v.value);
    expect(values).toEqual(
      expect.arrayContaining([
        '#ebe9e3',
        'rgba(...)',
        'hsl(...)',
        'oklch(...)',
        'rgb(...)',
        'white',
        'rebeccapurple',
        '#000',
        '#ff0000',
        'tomato',
        '#123456',
        'black',
        '#abcdef',
        'hsla(...)',
        '#ff00aa',
        '#2e3440',
        'slategray',
      ]),
    );
  });

  it('catches forbidden px values (including 0.5px, CSS var fallbacks, media queries, and numeric React styles)', () => {
    const root = createFixture({
      'src/styles/bad-px.css': `
        .card {
          border-left: 0.5px solid var(--apsis-line-1);
          padding: 14px 18px;
          gap: var(--apsis-space-3, 12px);
          transform: translateX(-24px);
        }
        @media (max-width: 1024px) {
          .card { width: 272px; }
        }
      `,
      'src/client/bad-px.tsx': `
        import React from 'react';
        export function BadPx({ el }: { el: HTMLElement }) {
          el.style.width = '324px';
          return <div style={{ padding: 14, borderRadius: 10, fontSize: 13, marginTop: -20 }} />;
        }
      `,
    });

    const result = auditUiShellTokens(root);
    expect(result.ok).toBe(false);

    const pxValues = result.violations.filter((v) => v.kind === 'px').map((v) => v.value);
    expect(pxValues).toEqual(
      expect.arrayContaining([
        '0.5px',
        '14px',
        '18px',
        '12px',
        '24px',
        '1024px',
        '272px',
        '324px',
        '14 (px)',
        '10 (px)',
        '13 (px)',
        '-20 (px)',
      ]),
    );
  });

  it('catches hardcoded durations in CSS and TS/TSX style strings while allowing 0ms / 0s', () => {
    const root = createFixture({
      'src/styles/bad-dur.css': `
        .anim {
          transition: width 420ms var(--apsis-ease-out), opacity .24s ease;
          animation: spin 1.5s linear infinite;
          transition-delay: var(--apsis-dur-fast, 160ms);
        }
      `,
      'src/client/bad-dur.tsx': `
        import React from 'react';
        const BAD_TRANSITION = 'transform 180ms ease-out';
        export function BadDur({ el }: { el: HTMLElement }) {
          el.style.transitionDuration = '0.2s';
          return <div style={{ transition: 'opacity 250ms ease', animationDelay: '0ms' }}>{BAD_TRANSITION}</div>;
        }
      `,
    });

    const result = auditUiShellTokens(root);
    expect(result.ok).toBe(false);

    const durValues = result.violations.filter((v) => v.kind === 'duration').map((v) => v.value);
    expect(durValues).toEqual(
      expect.arrayContaining(['420ms', '.24s', '1.5s', '160ms', '180ms', '0.2s', '250ms']),
    );
    expect(durValues).not.toContain('0ms');
  });

  it('supports apsis-token-allow with non-empty reason and rejects empty/detached directives', () => {
    const root = createFixture({
      'src/styles/allows.css': `
        .allowed {
          /* apsis-token-allow: spec exception from static mockup */
          padding: 14px;
          color: #112233; /* apsis-token-allow: explicit same-line test override */
          border-color: #445566;
        }
        .rejectedEmpty {
          /* apsis-token-allow:   */
          padding: 22px;
        }
        .rejectedDetached {
          /* apsis-token-allow: detached by blank line */

          padding: 26px;
        }
      `,
      'src/client/allows.tsx': `
        import React from 'react';
        export function AllowDemo() {
          // apsis-token-allow: intentional JS style demo
          const style: React.CSSProperties = { padding: 18 };
          // apsis-token-allow:
          const badStyle: React.CSSProperties = { padding: 28 };
          return <div style={style}><span style={badStyle} /></div>;
        }
      `,
    });

    const result = auditUiShellTokens(root);
    expect(result.ok).toBe(false);

    // Three legitimately allowed lines must be recorded in allowances
    expect(result.allowances).toHaveLength(3);
    expect(result.allowances.map((a) => a.value)).toEqual(
      expect.arrayContaining(['14px', '#112233', '18 (px)']),
    );

    // `#445566` (next line after same-line allow), `22px` (empty allow), `26px` (detached),
    // `28 (px)` (empty TS allow), plus 2 `allow-missing-reason` violations must all be flagged.
    expect(result.violations.map((v) => `${v.kind}:${v.value}`)).toEqual(
      expect.arrayContaining([
        'color:#445566',
        'allow-missing-reason:apsis-token-allow',
        'px:22px',
        'px:26px',
        'px:28 (px)',
      ]),
    );
    expect(result.violations.filter((v) => v.kind === 'allow-missing-reason')).toHaveLength(2);
  });

  it('catches conditional/template style expressions and cssText without false positives on spaced interpolations', () => {
    const root = createFixture({
      'src/client/dynamic.tsx': `
        import React from 'react';
        export function Dynamic({ active, width, el }: { active: boolean; width: number; el: HTMLElement }) {
          el.style.cssText = '-webkit-mask: linear-gradient(#000 0 0); color: crimson; padding: 14px;';
          return (
            <div
              style={{
                width: \`\${  width  }px\`,
                color: active ? 'white' : 'var(--apsis-text)',
                padding: active ? 14 : 0,
                transition: active ? 'opacity 220ms ease' : 'none',
                border: \`1px solid \${active ? '#ff5500' : 'var(--apsis-line-1)'} 18px\`,
              }}
            >
              <svg fill={active ? 'red' : 'currentColor'} />
            </div>
          );
        }
      `,
    });

    const result = auditUiShellTokens(root);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => `${v.kind}:${v.value}`)).toEqual(
      expect.arrayContaining([
        'color:crimson',
        'px:14px',
        'color:white',
        'px:14 (px)',
        'duration:220ms',
        'color:#ff5500',
        'px:18px',
        'color:red',
      ]),
    );
    // Ensure `#000` inside `-webkit-mask` in cssText was allowed, and `#ff5500` was reported once (not duplicated)
    expect(result.violations.filter((v) => v.value === '#000')).toHaveLength(0);
    expect(result.violations.filter((v) => v.value === '#ff5500')).toHaveLength(1);
  });

  it('CLI exits 0 on clean fixture, exits non-zero on violations, and throws if src/ is missing', () => {
    const emptyRoot = mkdtempSync(join(tmpdir(), 'apsis-check-tokens-nosrc-'));
    tempDirs.push(emptyRoot);
    expect(() => auditUiShellTokens(emptyRoot)).toThrow(/Expected source directory not found/);

    const cleanRoot = createFixture({
      'src/clean.css': '.ok { color: var(--apsis-text); padding: 0; border-width: 1px; }\n',
    });
    const passOut = execFileSync(process.execPath, [CHECK_TOKENS_SCRIPT, cleanRoot], {
      encoding: 'utf8',
    });
    expect(passOut).toContain('[check-tokens] PASS');

    const badRoot = createFixture({
      'src/bad.css': '.bad { color: #ff0000; padding: 14px; }\n',
    });
    const badResult = auditUiShellTokens(badRoot);
    expect(formatAuditReport(badResult)).toContain('[check-tokens] FAIL');

    let failedExitCode = 0;
    let failStdout = '';
    try {
      execFileSync(process.execPath, [CHECK_TOKENS_SCRIPT, '--json', badRoot], {
        encoding: 'utf8',
      });
    } catch (error) {
      failedExitCode = error.status ?? 1;
      failStdout = String(error.stdout ?? '');
    }
    expect(failedExitCode).toBe(1);
    const parsed = JSON.parse(failStdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.violations).toHaveLength(2);
  });

  it('catches undefined var(--apsis-*) references while allowing tokens.css, local CSS declarations, and runtime TS injections', () => {
    const root = createFixture({
      'src/styles/tokens.css': `
        :root {
          --apsis-warm: #d2c5ac;
          --apsis-weight-strong: 600;
        }
      `,
      'src/client/sample.module.css': `
        @property --apsis-local-angle {
          syntax: "<angle>";
          inherits: false;
          initial-value: 0deg;
        }
        .ok {
          --apsis-local-var: var(--apsis-warm);
          color: var(--apsis-local-var);
          background: var(--apsis-runtime-accent, var(--apsis-warm));
          border-color: var(--apsis-dom-injected);
          transform: rotate(var(--apsis-local-angle));
          font-weight: var(--apsis-weight-strong);
        }
        .bad {
          width: var(--apsis-space-10);
          color: var(--apsis-runtime-accent, var(--apsis-accent));
          font-weight: var(--apsis-weight-semibold);
        }
      `,
      'src/client/sample.tsx': `
        import React from 'react';
        export function Sample({ el }: { el: HTMLElement }) {
          el.style.setProperty('--apsis-dom-injected', 'var(--apsis-warm)');
          // Merely mentioning '--apsis-accent' as a read string must NOT count as a declaration
          const readOnly = ['--apsis-accent'];
          return <div data-r={readOnly.length} style={{ '--apsis-runtime-accent': 'var(--apsis-warm)' } as React.CSSProperties} />;
        }
      `,
    });

    const result = auditUiShellTokens(root);
    expect(result.ok).toBe(false);
    const undefinedViolations = result.violations.filter((v) => v.kind === 'undefined-token');
    expect(undefinedViolations.map((v) => v.value)).toEqual([
      '--apsis-space-10',
      '--apsis-accent',
      '--apsis-weight-semibold',
    ]);
  });

  it('passes with zero violations on the real @apsis-ai/ui-shell package', () => {
    const pkgRoot = resolve(__filename, '..', '..');
    const result = auditUiShellTokens(pkgRoot);
    expect(result.scannedFiles.length).toBeGreaterThan(0);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });
});
