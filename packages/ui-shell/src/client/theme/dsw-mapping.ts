/**
 * Complete `--dsw-*` -> `--apsis-*` semantic token mapping table for Apsis Phase 4 Batch 0.
 *
 * Rules (per `collab/23_phase4_batch0_brief_clair.md` §3 & §7 C):
 * - Applied through `ctx.theme.overrideTokens('apsis-ui-shell', buildApsisThemeOverrides())`
 *   with identical Apsis dark values in both `light` and `dark` slots, leaving native
 *   `preference`, `themes`, `AppearanceRow`, and persisted Host settings untouched.
 * - Every `--dsw-*` declared in `@deepseek-ai/dsh-client-ui-theme/src/styles/*.css` (453 tokens)
 *   belongs to exactly one of:
 *   1. `DSW_TOKEN_MAPPINGS` (inline overrides on `document.body.style` via `overrideTokens`),
 *   2. `DSW_SCOPED_CSS_OVERRIDES` (4 `body, body *` elevation tokens overridden in `host-overrides.css`),
 *   3. `DSW_TOKEN_WHITELIST` (explicitly kept on host value with an itemized rationale).
 * - Companion non-`--dsw-*` / undeclared-but-referenced client tokens (`--ds-font-family-code`,
 *   `--dsw-font-mono`, `--dsw-font`, `--dsw-alias-bg-l1`, etc.) are also included in
 *   `DSW_TOKEN_MAPPINGS` so native stylesheets resolve cleanly to Apsis tokens.
 * - Runtime color invariant: `--dsw-alias-bg-base` (`var(--apsis-canvas)`) and
 *   `--dsw-alias-label-primary` (`var(--apsis-text)`) resolve to opaque direct sRGB hex
 *   colors (no `color-mix()` / alpha < 1) for `ui-sidebar-terminal` (`terminal-cursor.ts`)
 *   and `ui-brand-official` (`home-whale/code-fill.ts`).
 */

interface UiFontSpec {
  readonly suffix: string
  readonly weight: string
  readonly size: string
}

const UI_FONT_SPECS: readonly UiFontSpec[] = [
  { suffix: 'xl-24', weight: 'var(--apsis-weight-strong)', size: 'var(--apsis-type-h1)' },
  { suffix: 'l-20', weight: 'var(--apsis-weight-medium)', size: 'var(--apsis-type-h2)' },
  { suffix: 'm-18', weight: 'var(--apsis-weight-medium)', size: 'var(--apsis-type-body)' },
  { suffix: 'base-16', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-body)' },
  { suffix: 'base-strong-16', weight: 'var(--apsis-weight-medium)', size: 'var(--apsis-type-body)' },
  { suffix: 's-14', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-md)' },
  { suffix: 's-strong-14', weight: 'var(--apsis-weight-medium)', size: 'var(--apsis-type-md)' },
  { suffix: 'xs-13', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-sm)' },
  { suffix: 'xs-strong-13', weight: 'var(--apsis-weight-medium)', size: 'var(--apsis-type-sm)' },
  { suffix: 'xxs-12', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-xs)' },
  { suffix: 'xxs-strong-12', weight: 'var(--apsis-weight-medium)', size: 'var(--apsis-type-xs)' },
  // Clair §7 C #2: `--dsw-font-xxxs-11` merges into 12px (`--apsis-type-xs`); never render < 12px.
  { suffix: 'xxxs-11', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-xs)' },
  { suffix: 'xxxs-strong-11', weight: 'var(--apsis-weight-medium)', size: 'var(--apsis-type-xs)' },
] as const

function buildUiFontMappings(): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const { suffix, weight, size } of UI_FONT_SPECS) {
    const base = `--dsw-font-${suffix}`
    entries[base] = `${weight} ${size}/var(--apsis-leading-ui) var(--dsw-font-family)`
    entries[`${base}-font-family`] = 'var(--dsw-font-family)'
    entries[`${base}-font-weight`] = weight
    entries[`${base}-line-height`] = 'var(--apsis-leading-ui)'
    entries[`${base}-font-size`] = size
    entries[`${base}-font-style`] = 'normal'
  }
  return entries
}

interface MarkdownFontSpec {
  readonly suffix: string
  readonly family: 'var(--dsw-font-family)' | 'var(--ds-font-family-code)'
  readonly weight: string
  readonly size: string
  readonly leading: string
  readonly style?: 'normal' | 'italic'
}

const MARKDOWN_FONT_SPECS: readonly MarkdownFontSpec[] = [
  { suffix: 'h1', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-bold)', size: 'var(--apsis-type-h1)', leading: 'var(--apsis-leading-tight)' },
  { suffix: 'h2', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-bold)', size: 'var(--apsis-type-h2)', leading: 'var(--apsis-leading-tight)' },
  { suffix: 'h3', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-strong)', size: 'var(--apsis-type-h3)', leading: 'var(--apsis-leading-ui)' },
  { suffix: 'h4', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-strong)', size: 'var(--apsis-type-h4)', leading: 'var(--apsis-leading-ui)' },
  { suffix: 'base', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-body)', leading: 'var(--apsis-leading-body)' },
  { suffix: 'base-strong', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-bold)', size: 'var(--apsis-type-body)', leading: 'var(--apsis-leading-body)' },
  { suffix: 'base-italic', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-body)', leading: 'var(--apsis-leading-body)', style: 'italic' },
  { suffix: 'base-strong-italic', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-bold)', size: 'var(--apsis-type-body)', leading: 'var(--apsis-leading-body)', style: 'italic' },
  { suffix: 'table', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-md-table)', leading: 'var(--apsis-leading-snug)' },
  { suffix: 'table-head', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-strong)', size: 'var(--apsis-type-md-table)', leading: 'var(--apsis-leading-snug)' },
  { suffix: 'small', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-sm)', leading: 'var(--apsis-leading-snug)' },
  { suffix: 'small-strong', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-strong)', size: 'var(--apsis-type-sm)', leading: 'var(--apsis-leading-snug)' },
  { suffix: 'small-italic', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-sm)', leading: 'var(--apsis-leading-snug)', style: 'italic' },
  { suffix: 'small-strong-italic', family: 'var(--dsw-font-family)', weight: 'var(--apsis-weight-strong)', size: 'var(--apsis-type-sm)', leading: 'var(--apsis-leading-snug)', style: 'italic' },
  { suffix: 'code', family: 'var(--ds-font-family-code)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-md-inline-code)', leading: 'var(--apsis-leading-ui)' },
  { suffix: 'code-block', family: 'var(--ds-font-family-code)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-code)', leading: 'var(--apsis-leading-snug)' },
  { suffix: 'code-block-small', family: 'var(--ds-font-family-code)', weight: 'var(--apsis-weight-regular)', size: 'var(--apsis-type-code)', leading: 'var(--apsis-leading-snug)' },
] as const

function buildMarkdownFontMappings(): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const { suffix, family, weight, size, leading, style = 'normal' } of MARKDOWN_FONT_SPECS) {
    const base = `--dsw-font-markdown-${suffix}`
    const stylePrefix = style === 'italic' ? 'italic ' : ''
    entries[base] = `${stylePrefix}${weight} ${size}/${leading} ${family}`
    entries[`${base}-font-family`] = family
    entries[`${base}-font-weight`] = weight
    entries[`${base}-line-height`] = leading
    entries[`${base}-font-size`] = size
    entries[`${base}-font-style`] = style
  }
  return entries
}

/**
 * All `--dsw-*` (and companion) tokens mapped onto `document.body.style` via `ctx.theme.overrideTokens`.
 */
export const DSW_TOKEN_MAPPINGS: Readonly<Record<string, string>> = Object.freeze({
  // ── Backgrounds & Surfaces ───────────────────────────────────────────────
  '--dsw-alias-bg-base': 'var(--apsis-canvas)',
  '--dsw-alias-bg-document-preview': 'var(--apsis-canvas)',
  '--dsw-alias-bg-presentation-stage': 'var(--apsis-canvas)',
  '--dsw-alias-bg-layer-1': 'var(--apsis-surface-1)',
  '--dsw-alias-bg-layer-2': 'var(--apsis-surface-2)',
  '--dsw-alias-bg-layer-3': 'var(--apsis-surface-3)',
  '--dsw-alias-bg-module-platform': 'var(--apsis-selected)',
  '--dsw-alias-bg-multi-select': 'var(--apsis-surface-2)',
  '--dsw-alias-bg-overlay': 'var(--apsis-popover-fill)',
  '--dsw-alias-bg-skeleton': 'var(--apsis-fill-2)',
  '--dsw-alias-appearance-selected-fill': 'var(--apsis-selected)',
  '--dsw-alias-appearance-selected-border': 'var(--apsis-text-dim)',
  '--dsw-alias-card-fill': 'var(--apsis-card-fill)',
  '--dsw-alias-card-fill-hover': 'var(--apsis-hover)',
  '--dsw-alias-card-tile-fill': 'var(--apsis-fill-2)',
  '--dsw-alias-settings-card-fill': 'var(--apsis-surface-2)',
  '--dsw-alias-settings-card-stroke': 'var(--apsis-line-3)',

  // Unblurred floating surfaces -> solid `--apsis-surface-2` (Clair §7 C #2).
  '--dsw-alias-hovercard-bg': 'var(--apsis-surface-2)',
  '--dsw-alias-toast-bg': 'var(--apsis-surface-2)',
  '--dsw-alias-tooltip-bg': 'var(--apsis-surface-2)',
  '--dsw-alias-tooltip-key-bg': 'var(--apsis-fill-3)',
  '--dsw-alias-menu-group-header-fill': 'var(--apsis-surface-2)',

  // Blurred menus keep translucent popover fill + glass backdrop filter.
  '--dsw-menu-surface-fill': 'var(--apsis-popover-fill)',
  '--dsw-menu-backdrop-filter': 'var(--apsis-glass-filter)',
  '--dsw-specific-menu': 'var(--apsis-popover-fill)',

  // Sidebar, input, bubbles & component-specific surfaces.
  '--dsw-specific-sidebar-fill': 'var(--apsis-glass-fill)',
  '--dsw-specific-sidebar-nav-item-active': 'var(--apsis-selected)',
  '--dsw-specific-sidebar-nav-item-active-accent': 'var(--apsis-selected)',
  '--dsw-specific-input-major': 'var(--apsis-surface-1)',
  '--dsw-specific-login-input': 'var(--apsis-surface-1)',
  '--dsw-specific-selector': 'var(--apsis-surface-2)',
  '--dsw-specific-tip': 'var(--apsis-surface-2)',
  '--dsw-specific-bubble': 'transparent',
  '--dsw-specific-bubble-highlight': 'var(--apsis-fill-2)',
  '--dsw-specific-file-upload-track': 'var(--apsis-fill-2)',
  '--dsw-specific-guide-hero': 'var(--apsis-text-muted)',
  '--dsw-specific-sidebar-right-flash': 'var(--apsis-link)',

  // Darwin-only macOS vibrancy sidebar tokens -> transparent (Clair §7 C #2; prevents double-tint over `.glass`).
  '--dsw-specific-sidebar-glass-collapsed-fill': 'transparent',
  '--dsw-specific-sidebar-glass-collapsed-hover': 'transparent',
  '--dsw-specific-sidebar-glass-fill': 'transparent',
  '--dsw-specific-sidebar-glass-hover': 'transparent',
  '--dsw-specific-sidebar-tint': 'transparent',
  '--dsw-specific-sidebar-wash-bottom': 'transparent',
  '--dsw-specific-sidebar-wash-bottom-clear': 'transparent',
  '--dsw-specific-sidebar-wash-top': 'transparent',
  '--dsw-specific-sidebar-wash-top-clear': 'transparent',

  // ── Borders, Focus, Radii & Shadows ──────────────────────────────────────
  '--dsw-alias-border-l1': 'var(--apsis-line-1)',
  '--dsw-alias-border-l2': 'var(--apsis-line-2)',
  '--dsw-alias-border-l2-darkmode-thin': 'var(--apsis-line-1)',
  '--dsw-alias-border-l3': 'var(--apsis-line-3)',
  '--dsw-alias-border-l4': 'var(--apsis-line-3)',
  '--dsw-alias-border-inverted': 'var(--apsis-line-1)',
  '--dsw-alias-border-inverted2': 'var(--apsis-line-2)',
  '--dsw-alias-border-selected': 'var(--apsis-text-dim)',
  '--dsw-elevation-stroke-color': 'var(--apsis-line-3)',

  // Explicit focus ring color keeps keyboard focus off warm `--dsw-alias-state-business-primary`.
  '--dsw-focus-ring-color': 'var(--apsis-focus-ring)',
  '--dsw-focus-ring-width': 'var(--apsis-focus-ring-width)',

  '--dsw-radius-xs': 'var(--apsis-radius-xs)',
  '--dsw-radius-sm': 'var(--apsis-radius-sm)',
  '--dsw-radius-md': 'var(--apsis-radius-md)',
  '--dsw-radius-lg': 'var(--apsis-radius-lg)',
  '--dsw-radius-xl': 'var(--apsis-radius-xl)',
  '--dsw-radius-panel': 'var(--apsis-radius-lg)',
  '--dsw-corner-shape': 'round',

  '--dsw-shadow-lv1': 'var(--apsis-shadow-glass)',
  '--dsw-shadow-lv1-blur': 'var(--apsis-shadow-glass)',
  '--dsw-shadow-lv2': 'var(--apsis-shadow-float)',
  '--dsw-shadow-lv3': 'var(--apsis-shadow-float)',

  // ── Labels & Text ────────────────────────────────────────────────────────
  '--dsw-alias-label-primary': 'var(--apsis-text)',
  '--dsw-alias-label-primary-bluish': 'var(--apsis-text)',
  '--dsw-alias-label-primary-dimmed': 'var(--apsis-text-dim)',
  '--dsw-alias-label-primary-foreground': 'var(--apsis-on-warm)',
  '--dsw-alias-label-primary-inverted': 'var(--apsis-canvas)',
  '--dsw-alias-label-on-color': 'var(--apsis-text)',
  '--dsw-alias-label-secondary': 'var(--apsis-text-dim)',
  '--dsw-alias-label-tertiary': 'var(--apsis-text-muted)',
  '--dsw-alias-label-caption': 'var(--apsis-text-faint)',
  '--dsw-alias-label-dimmed': 'var(--apsis-text-faint)',
  '--dsw-alias-label-document-preview': 'var(--apsis-text-dim)',
  '--dsw-alias-label-shimmer': 'var(--apsis-text-muted)',
  '--dsw-alias-menu-icon': 'var(--apsis-text-dim)',
  '--dsw-alias-hovercard-label-primary': 'var(--apsis-text)',
  '--dsw-alias-hovercard-label-secondary': 'var(--apsis-text-dim)',
  '--dsw-alias-hovercard-label-tertiary': 'var(--apsis-text-muted)',
  '--dsw-alias-hovercard-state-error': 'var(--apsis-danger)',
  '--dsw-alias-toast-label': 'var(--apsis-text)',
  '--dsw-alias-toast-action': 'var(--apsis-link)',
  '--dsw-alias-tooltip-label': 'var(--apsis-text)',

  // ── Brand, Buttons, Interactive & Controls ───────────────────────────────
  '--dsw-alias-brand-primary': 'var(--apsis-warm)',
  '--dsw-alias-brand-primary-invert': 'var(--apsis-warm)',
  '--dsw-alias-brand-primary-new-colorprimary-new-color': 'var(--apsis-link)',
  '--dsw-alias-brand-text': 'var(--apsis-on-warm)',
  '--dsw-alias-button-primary-fill': 'var(--apsis-warm)',
  // 待样张 (Clair §7 C #2): champagne primary button hover mix to verify in screenshots.
  '--dsw-alias-button-primary-hover': 'color-mix(in srgb, var(--apsis-warm) 88%, var(--apsis-text))',
  '--dsw-alias-button-primary-dimmed': 'var(--apsis-surface-3)',
  '--dsw-alias-button-contrast-fill': 'var(--apsis-text)',
  '--dsw-alias-button-info-fill': 'var(--apsis-metal-fill)',
  '--dsw-alias-button-info-hover': 'var(--apsis-surface-3)',
  '--dsw-alias-button-elevated-fill': 'var(--apsis-fill-2)',
  '--dsw-alias-button-floating-fill': 'var(--apsis-surface-2)',
  '--dsw-alias-button-floating-hover': 'var(--apsis-surface-3-hover)',
  '--dsw-alias-button-ghost-active-border': 'var(--apsis-line-3)',
  '--dsw-alias-button-ghost-active-fill': 'var(--apsis-selected)',
  '--dsw-alias-button-ghost-active-hover': 'var(--apsis-selected-hover)',
  '--dsw-alias-button-tool-bar-fill': 'var(--apsis-fill-2)',
  '--dsw-alias-button-tool-bar-fill-invisible': 'var(--apsis-fill-1)',
  '--dsw-alias-button-tool-bar-hover': 'var(--apsis-fill-3)',
  '--dsw-alias-interactive-bg-hover': 'var(--apsis-hover)',
  '--dsw-alias-interactive-bg-active': 'var(--apsis-selected)',
  '--dsw-alias-interactive-bg-hover-accent': 'var(--apsis-fill-2)',
  '--dsw-alias-interactive-bg-hover-danger': 'var(--apsis-danger-fill)',
  '--dsw-alias-interactive-bg-hover-solid': 'var(--apsis-surface-3-hover)',
  '--dsw-alias-turn-trigger-bg': 'var(--apsis-fill-1)',
  '--dsw-alias-turn-trigger-bg-hover': 'var(--apsis-hover)',
  '--dsw-alias-switch-thumb': 'var(--apsis-text-dim)',
  '--dsw-alias-link': 'var(--apsis-link)',

  // ── Markdown, Diff, Semantic States, Scrollbars, Illustrations, Gradients ─
  '--dsw-alias-markdown-inline-code': 'var(--apsis-code-fill)',
  '--dsw-alias-markdown-code-block': 'var(--apsis-code-block-fill)',
  '--dsw-alias-markdown-code-block-banner': 'var(--apsis-fill-2)',
  '--dsw-alias-markdown-citation': 'var(--apsis-fill-2)',
  '--dsw-alias-markdown-code-segment-selected': 'var(--apsis-selected)',
  '--dsw-alias-markdown-code-segment-unselected': 'var(--apsis-fill-1)',
  '--dsw-alias-markdown-placeholder': 'var(--apsis-fill-1)',
  '--dsw-alias-markdown-tag': 'var(--apsis-fill-2)',
  '--dsw-alias-code-diff-added': 'var(--apsis-diff-added)',
  '--dsw-alias-code-diff-deleted': 'var(--apsis-diff-deleted)',
  '--dsw-alias-state-business-primary': 'var(--apsis-warm)',
  '--dsw-alias-state-success-primary': 'var(--apsis-success)',
  '--dsw-alias-state-warn-primary': 'var(--apsis-warn)',
  '--dsw-alias-state-warn-label': 'var(--apsis-warn)',
  '--dsw-alias-state-error-primary': 'var(--apsis-danger)',
  '--dsw-alias-scrollbar-bg-l1': 'var(--apsis-scrollbar)',
  '--dsw-alias-scrollbar-bg-l2': 'var(--apsis-scrollbar)',
  '--dsw-alias-scrollbar-hover-l1': 'var(--apsis-scrollbar-hover)',
  '--dsw-alias-scrollbar-hover-l2': 'var(--apsis-scrollbar-hover)',
  '--dsw-alias-illustration-background': 'var(--apsis-canvas)',
  '--dsw-alias-illustration-backing': 'var(--apsis-surface-1)',
  '--dsw-alias-illustration-inset': 'var(--apsis-surface-1)',
  '--dsw-alias-illustration-shadow': 'var(--apsis-surface-1)',
  '--dsw-alias-illustration-surface': 'var(--apsis-surface-2)',
  '--dsw-alias-illustration-detail': 'var(--apsis-text-faint)',
  '--dsw-linear-gradient-think': 'linear-gradient(180deg, var(--apsis-canvas) 0%, transparent 100%)',
  '--dsw-linear-think-select': 'linear-gradient(180deg, var(--apsis-surface-1) 0%, transparent 100%)',

  // ── Typography (preserve user Settings `--dsh-font-family-*` ahead of Apsis stack) ─
  '--dsw-font-family': 'var(--dsh-font-family-text, var(--apsis-font-sans)), var(--apsis-font-sans)',
  '--dsw-font-family-brand': 'var(--apsis-font-sans)',
  ...buildUiFontMappings(),
  ...buildMarkdownFontMappings(),

  // ── Companion Tokens (non-`--dsw-*` / undeclared-in-ui-theme tokens consumed by client CSS) ─
  '--ds-font-family-code': 'var(--dsh-font-family-code, var(--apsis-font-mono)), var(--apsis-font-mono)',
  '--dsw-font-mono': 'var(--dsh-font-family-code, var(--apsis-font-mono)), var(--apsis-font-mono)',
  '--dsw-font': 'var(--dsw-font-family)',
  '--dsw-alias-bg-l1': 'var(--apsis-canvas)',
  '--dsw-alias-bg-l2': 'var(--apsis-surface-1)',
  '--dsw-alias-bg-layer-4': 'var(--apsis-surface-3)',
  '--dsw-alias-fill-l1': 'var(--apsis-fill-1)',
  '--dsw-alias-fill-l2': 'var(--apsis-fill-2)',
  '--dsw-alias-fill-tsp-secondary': 'var(--apsis-fill-2)',
  '--dsw-alias-label-error': 'var(--apsis-danger)',
  '--dsw-alias-label-quaternary': 'var(--apsis-text-faint)',
  '--dsw-alias-separator-primary': 'var(--apsis-line-1)',
})

/**
 * The 4 `body, body *` elevation custom properties from `ui-theme/src/styles/gradient-shadow-text.css:31-40`.
 * Because `body *` redeclares them on every descendant, inline styles on `body` cannot override them;
 * they are overridden via unlayered scoped rules in `src/client/theme/host-overrides.css`.
 */
export const DSW_SCOPED_CSS_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  '--dsw-elevation-stroke': '0 0 0 var(--apsis-line-width) var(--dsw-elevation-stroke-color)',
  '--dsw-elevation-panel': 'var(--dsw-elevation-stroke), var(--apsis-shadow-glass)',
  '--dsw-elevation-prominent': 'var(--dsw-elevation-stroke), var(--apsis-shadow-float)',
  '--dsw-elevation-soft': 'var(--dsw-elevation-stroke), var(--apsis-shadow-glass)',
})

const STATIC_PALETTE_REASON =
  '沿用宿主值：静态原始色板步阶，语义映射已在 --dsw-alias-* / --dsw-specific-* 层完成；直接引用仅见于文件类型图标与 ANSI 配色'

const STATIC_PALETTE_TOKENS: readonly string[] = [
  '--dsw-static-amber-100',
  '--dsw-static-amber-400',
  '--dsw-static-amber-500',
  '--dsw-static-amber-600',
  '--dsw-static-amber-900',
  '--dsw-static-blue-100',
  '--dsw-static-blue-300',
  '--dsw-static-blue-400',
  '--dsw-static-blue-450',
  '--dsw-static-blue-50',
  '--dsw-static-blue-500',
  '--dsw-static-blue-50p',
  '--dsw-static-blue-600',
  '--dsw-static-blue-75',
  '--dsw-static-blue-800',
  '--dsw-static-blue-900',
  '--dsw-static-blue-950',
  '--dsw-static-deepseek-100',
  '--dsw-static-deepseek-200',
  '--dsw-static-deepseek-300',
  '--dsw-static-deepseek-400',
  '--dsw-static-deepseek-450',
  '--dsw-static-deepseek-50',
  '--dsw-static-deepseek-500',
  '--dsw-static-deepseek-600',
  '--dsw-static-deepseek-700-delete',
  '--dsw-static-deepseek-800',
  '--dsw-static-deepseek-900',
  '--dsw-static-green-100',
  '--dsw-static-green-400',
  '--dsw-static-green-500',
  '--dsw-static-green-500-a08',
  '--dsw-static-green-500-a12',
  '--dsw-static-green-900',
  '--dsw-static-neutral-00',
  '--dsw-static-neutral-100',
  '--dsw-static-neutral-1000',
  '--dsw-static-neutral-150',
  '--dsw-static-neutral-200',
  '--dsw-static-neutral-250',
  '--dsw-static-neutral-300',
  '--dsw-static-neutral-400',
  '--dsw-static-neutral-50',
  '--dsw-static-neutral-500',
  '--dsw-static-neutral-550',
  '--dsw-static-neutral-600',
  '--dsw-static-neutral-700',
  '--dsw-static-neutral-800',
  '--dsw-static-neutral-850',
  '--dsw-static-neutral-900',
  '--dsw-static-neutral-bluish-00',
  '--dsw-static-neutral-bluish-100',
  '--dsw-static-neutral-bluish-1000',
  '--dsw-static-neutral-bluish-150',
  '--dsw-static-neutral-bluish-200',
  '--dsw-static-neutral-bluish-300',
  '--dsw-static-neutral-bluish-310',
  '--dsw-static-neutral-bluish-400',
  '--dsw-static-neutral-bluish-50',
  '--dsw-static-neutral-bluish-500',
  '--dsw-static-neutral-bluish-55',
  '--dsw-static-neutral-bluish-60',
  '--dsw-static-neutral-bluish-600',
  '--dsw-static-neutral-bluish-700',
  '--dsw-static-neutral-bluish-75',
  '--dsw-static-neutral-bluish-750',
  '--dsw-static-neutral-bluish-800',
  '--dsw-static-neutral-bluish-850',
  '--dsw-static-neutral-bluish-875',
  '--dsw-static-neutral-bluish-90',
  '--dsw-static-neutral-bluish-900',
  '--dsw-static-neutral-bluish-950',
  '--dsw-static-red-100',
  '--dsw-static-red-400',
  '--dsw-static-red-400-a12',
  '--dsw-static-red-50',
  '--dsw-static-red-500',
  '--dsw-static-red-600',
  '--dsw-static-red-600-a08',
  '--dsw-static-red-900',
  '--dsw-static-violet-400',
  '--dsw-static-violet-600',
] as const

function buildWhitelistEntries(tokens: readonly string[], reason: string): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const token of tokens) {
    entries[token] = reason
  }
  return entries
}

/**
 * Unmapped host `--dsw-*` tokens intentionally retained on host dark values, each with an explicit rationale.
 */
export const DSW_TOKEN_WHITELIST: Readonly<Record<string, string>> = Object.freeze({
  // 82 static palette steps
  ...buildWhitelistEntries(STATIC_PALETTE_TOKENS, STATIC_PALETTE_REASON),

  // Modal / drop / photo masks & mask blur
  '--dsw-alias-bg-mask-1': '沿用宿主值：模态弹窗暗幕遮罩，Apsis 令牌表未定义独立遮罩阶梯，沿用深色宿主暗幕',
  '--dsw-alias-bg-mask-2': '沿用宿主值：轻量浮层暗幕遮罩，Apsis 令牌表未定义独立遮罩阶梯，沿用深色宿主暗幕',
  '--dsw-alias-bg-mask-3': '沿用宿主值：重度模态暗幕遮罩，Apsis 令牌表未定义独立遮罩阶梯，沿用深色宿主暗幕',
  '--dsw-alias-bg-mask-drop': '沿用宿主值：拖拽释放暗幕遮罩，Apsis 令牌表未定义独立遮罩阶梯，沿用深色宿主暗幕',
  '--dsw-alias-bg-mask-photo': '沿用宿主值：图片灯箱近黑暗幕遮罩，沿用深色宿主值保证看图对比度',
  '--dsw-mask-blur': '沿用宿主值：模态遮罩不加背景模糊（none），与 Apsis 规范一致',

  // Context-meter chart categories
  '--dsw-alias-chart-messages': '沿用宿主值：上下文统计图表消息分类色，Apsis 语义令牌未定义多色图表色板',
  '--dsw-alias-chart-system': '沿用宿主值：上下文统计图表系统分类色，Apsis 语义令牌未定义多色图表色板',
  '--dsw-alias-chart-tools': '沿用宿主值：上下文统计图表工具分类紫，Apsis 语义令牌未定义多色图表色板',

  // JSON tree syntax colors
  '--dsw-alias-json-tree-hover': '沿用宿主值：JSON 树行悬停微底色，归属未独立的语法高亮色板',
  '--dsw-alias-json-tree-icon': '沿用宿主值：JSON 树展开图标灰，归属未独立的语法高亮色板',
  '--dsw-alias-json-tree-keyword': '沿用宿主值：JSON 树关键字语法色，Apsis 尚未定义独立语法高亮令牌',
  '--dsw-alias-json-tree-number': '沿用宿主值：JSON 树数值语法色，Apsis 尚未定义独立语法高亮令牌',
  '--dsw-alias-json-tree-property': '沿用宿主值：JSON 树属性名语法色，Apsis 尚未定义独立语法高亮令牌',
  '--dsw-alias-json-tree-punctuation': '沿用宿主值：JSON 树标点语法色，Apsis 尚未定义独立语法高亮令牌',
  '--dsw-alias-json-tree-string': '沿用宿主值：JSON 树字符串语法色，Apsis 尚未定义独立语法高亮令牌',

  // Opaque file diff palette
  '--dsw-alias-file-diff-added-bg': '沿用宿主值：文件对比新增行需要不透明深绿底，与半透 --apsis-diff-added 语义不同',
  '--dsw-alias-file-diff-added-gutter': '沿用宿主值：文件对比新增行号槽需要不透明深绿底，Apsis 未单设行号槽令牌',
  '--dsw-alias-file-diff-added-marker': '沿用宿主值：文件对比新增标记高对比亮绿，保留深色宿主文件 diff 配色',
  '--dsw-alias-file-diff-deleted-bg': '沿用宿主值：文件对比删除行需要不透明深红底，与半透 --apsis-diff-deleted 语义不同',
  '--dsw-alias-file-diff-deleted-gutter': '沿用宿主值：文件对比删除行号槽需要不透明深红底，Apsis 未单设行号槽令牌',
  '--dsw-alias-file-diff-deleted-marker': '沿用宿主值：文件对比删除标记高对比亮红，保留深色宿主文件 diff 配色',

  // Onboarding artwork palette & gradients
  '--dsw-alias-onboarding-accent': '沿用宿主值：原生引导页专属装饰强调色，Apsis 无对应引导页语义令牌',
  '--dsw-alias-onboarding-card-fill': '沿用宿主值：原生引导页专属卡片材质底色，沿用深色宿主值',
  '--dsw-alias-onboarding-checkbox-border': '沿用宿主值：原生引导页专属复选框描边，深色态已自动引用 --dsw-alias-border-l2',
  '--dsw-alias-onboarding-secondary-fill': '沿用宿主值：原生引导页次按钮底色，Apsis 无对应引导页语义令牌',
  '--dsw-gradient-onboarding-blue-stops': '沿用宿主值：原生引导页蓝色装饰渐变色标，Apsis 无对应装饰渐变令牌',
  '--dsw-gradient-onboarding-cyan-stops': '沿用宿主值：原生引导页青色装饰渐变色标，Apsis 无对应装饰渐变令牌',
  '--dsw-gradient-onboarding-violet-stops': '沿用宿主值：原生引导页紫色装饰渐变色标，Apsis 无对应装饰渐变令牌',

  // Host-specific selection / trajectory / deep-diving / secondary-tertiary-done-idle states
  '--dsw-alias-bg-document-selection': '沿用宿主值：文档预览原色底上的通用蓝色选区高亮，保证跨文档可读性',
  '--dsw-alias-trajectory-accent': '沿用宿主值：轨迹面板回合高亮色，Apsis 未定义轨迹独立分类色',
  '--dsw-alias-label-deep-diving': '沿用宿主值：深度思考态专属蓝色标签，Apsis 无对应思考扫光语义色',
  '--dsw-alias-label-deep-diving-shimmer': '沿用宿主值：深度思考态专属蓝色扫光高亮，Apsis 无对应思考扫光语义色',
  '--dsw-alias-hovercard-state-done': '沿用宿主值：悬浮卡完成态紫色标识，Apsis 状态色板不含紫色',
  '--dsw-alias-state-done-primary': '沿用宿主值：完成态紫色标识，Apsis 状态色板不含紫色',
  '--dsw-alias-state-idle-primary': '沿用宿主值：空闲中性状态点色，Apsis 状态色板未定义 idle 语义色',
  '--dsw-alias-state-business-tertiary': '沿用宿主值：宿主三阶业务辅助底色，Apsis 未定义独立三阶业务色',
  '--dsw-alias-state-error-secondary': '沿用宿主值：宿主次阶错误色，Apsis 仅定义主错误色与填充色',
  '--dsw-alias-state-success-secondary': '沿用宿主值：宿主次阶成功色，Apsis 仅定义主成功色与填充色',
  '--dsw-alias-state-success-tertiary': '沿用宿主值：宿主三阶成功深底色，Apsis 仅定义半透 --apsis-success-fill',
  '--dsw-alias-state-warn-secondary': '沿用宿主值：宿主次阶警告色，Apsis 仅定义主警告色与填充色',
  '--dsw-alias-state-warn-tertiary': '沿用宿主值：宿主三阶警告深底色，Apsis 仅定义半透 --apsis-warn-fill',
})

/**
 * Convert `DSW_TOKEN_MAPPINGS` into `{ light, dark }` mode pairs for `ctx.theme.overrideTokens`.
 * Both modes receive the identical Apsis dark value so Apsis stays dark even if the user's
 * persisted native preference is `light` or `system` (light).
 */
export function buildApsisThemeOverrides(): Record<string, { light: string; dark: string }> {
  const overrides: Record<string, { light: string; dark: string }> = {}
  for (const [token, value] of Object.entries(DSW_TOKEN_MAPPINGS)) {
    overrides[token] = { light: value, dark: value }
  }
  return overrides
}
