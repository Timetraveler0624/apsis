import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  buildApsisThemeOverrides,
  DSW_SCOPED_CSS_OVERRIDES,
  DSW_TOKEN_MAPPINGS,
  DSW_TOKEN_WHITELIST,
} from '../src/client/theme/dsw-mapping.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const uiThemeStylesDir = join(pkgRoot, 'node_modules', '@deepseek-ai', 'dsh-client-ui-theme', 'src', 'styles')
const apsisTokensPath = join(pkgRoot, 'src', 'styles', 'tokens.css')
const hostOverridesCssPath = join(pkgRoot, 'src', 'client', 'theme', 'host-overrides.css')

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, '')
}

function collectDeclaredCustomProps(css: string, prefix: string): Set<string> {
  const clean = stripCssComments(css)
  const props = new Set<string>()
  const pattern = new RegExp(`(${prefix}[a-zA-Z0-9_-]+)\\s*:`, 'gu')
  for (const match of clean.matchAll(pattern)) {
    const name = match[1]
    if (name !== undefined) props.add(name)
  }
  return props
}

function collectHostDswTokens(): Set<string> {
  expect(existsSync(uiThemeStylesDir), `Expected installed ui-theme styles at ${uiThemeStylesDir}`).toBe(true)
  const all = new Set<string>()
  for (const file of readdirSync(uiThemeStylesDir)) {
    if (!file.endsWith('.css')) continue
    const css = readFileSync(join(uiThemeStylesDir, file), 'utf8')
    for (const token of collectDeclaredCustomProps(css, '--dsw-')) {
      all.add(token)
    }
  }
  return all
}

function collectApsisDefinedTokens(): Set<string> {
  expect(existsSync(apsisTokensPath), `Expected migrated tokens.css at ${apsisTokensPath}`).toBe(true)
  const css = readFileSync(apsisTokensPath, 'utf8')
  return collectDeclaredCustomProps(css, '--apsis-')
}

describe('dsw-mapping 100% coverage & token integrity', () => {
  const hostDswTokens = collectHostDswTokens()
  const apsisTokens = collectApsisDefinedTokens()

  it('scans all 453 --dsw-* declarations from installed @deepseek-ai/dsh-client-ui-theme', () => {
    expect(hostDswTokens.size).toBe(453)
  })

  it('accounts for 100% of host --dsw-* tokens with zero missing and zero overlap across mappings, scoped overrides, and whitelist', () => {
    const mappedSet = new Set(Object.keys(DSW_TOKEN_MAPPINGS))
    const scopedSet = new Set(Object.keys(DSW_SCOPED_CSS_OVERRIDES))
    const whitelistSet = new Set(Object.keys(DSW_TOKEN_WHITELIST))

    const missing: string[] = []
    const overlaps: string[] = []

    for (const token of [...hostDswTokens].sort()) {
      const buckets: string[] = []
      if (mappedSet.has(token)) buckets.push('DSW_TOKEN_MAPPINGS')
      if (scopedSet.has(token)) buckets.push('DSW_SCOPED_CSS_OVERRIDES')
      if (whitelistSet.has(token)) buckets.push('DSW_TOKEN_WHITELIST')

      if (buckets.length === 0) missing.push(token)
      if (buckets.length > 1) overlaps.push(`${token} -> [${buckets.join(', ')}]`)
    }

    expect(missing).toEqual([])
    expect(overlaps).toEqual([])

    // Also guard against stale whitelist or scoped entries not present in host stylesheets.
    const staleWhitelist = [...whitelistSet].filter(token => !hostDswTokens.has(token))
    const staleScoped = [...scopedSet].filter(token => !hostDswTokens.has(token))
    expect(staleWhitelist).toEqual([])
    expect(staleScoped).toEqual([])
  })

  it('requires every whitelist entry to carry a clear non-empty reason', () => {
    for (const [token, reason] of Object.entries(DSW_TOKEN_WHITELIST)) {
      expect(reason.trim().length, `Whitelist reason for ${token} must not be empty`).toBeGreaterThan(8)
      expect(reason, `Whitelist reason for ${token} should state host retention`).toContain('沿用宿主值')
    }
  })

  it('references only real --apsis-* tokens defined in src/styles/tokens.css (and no --apsis-p-* primitives)', () => {
    const unknownRefs: string[] = []
    const primitiveRefs: string[] = []

    const checkValue = (token: string, value: string): void => {
      for (const match of value.matchAll(/var\(\s*(--apsis-[a-zA-Z0-9_-]+)/gu)) {
        const ref = match[1]
        if (ref === undefined) continue
        if (!apsisTokens.has(ref)) unknownRefs.push(`${token} -> ${ref}`)
        if (ref.startsWith('--apsis-p-')) primitiveRefs.push(`${token} -> ${ref}`)
      }
    }

    for (const [token, value] of Object.entries(DSW_TOKEN_MAPPINGS)) {
      checkValue(token, value)
    }
    for (const [token, value] of Object.entries(DSW_SCOPED_CSS_OVERRIDES)) {
      checkValue(token, value)
    }

    expect(unknownRefs).toEqual([])
    expect(primitiveRefs).toEqual([])
  })

  it('enforces all Design Audit §7 C #2 rulings verbatim', () => {
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-label-primary-foreground']).toBe('var(--apsis-on-warm)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-brand-text']).toBe('var(--apsis-on-warm)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-primary-hover']).toBe(
      'color-mix(in srgb, var(--apsis-warm) 88%, var(--apsis-text))',
    )
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-info-fill']).toBe('var(--apsis-metal-fill)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-label-on-color']).toBe('var(--apsis-text)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-brand-primary-new-colorprimary-new-color']).toBe('var(--apsis-link)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-contrast-fill']).toBe('var(--apsis-text)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-label-primary-inverted']).toBe('var(--apsis-canvas)')

    // Unblurred overlays -> solid surface-2; blurred menus -> popover-fill + glass-filter
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-tooltip-bg']).toBe('var(--apsis-surface-2)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-toast-bg']).toBe('var(--apsis-surface-2)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-hovercard-bg']).toBe('var(--apsis-surface-2)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-menu-group-header-fill']).toBe('var(--apsis-surface-2)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-bg-overlay']).toBe('var(--apsis-popover-fill)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-specific-menu']).toBe('var(--apsis-popover-fill)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-menu-surface-fill']).toBe('var(--apsis-popover-fill)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-menu-backdrop-filter']).toBe('var(--apsis-glass-filter)')

    // No sub-12px font size; round corners; focus ring off warm; user font families preserved
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-xxxs-11-font-size']).toBe('var(--apsis-type-xs)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-xxxs-strong-11-font-size']).toBe('var(--apsis-type-xs)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-corner-shape']).toBe('round')
    expect(DSW_TOKEN_MAPPINGS['--dsw-focus-ring-color']).toBe('var(--apsis-focus-ring)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-focus-ring-width']).toBe('var(--apsis-focus-ring-width)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-family']).toBe(
      'var(--dsh-font-family-text, var(--apsis-font-sans)), var(--apsis-font-sans)',
    )
    expect(DSW_TOKEN_MAPPINGS['--ds-font-family-code']).toBe(
      'var(--dsh-font-family-code, var(--apsis-font-mono)), var(--apsis-font-mono)',
    )
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-mono']).toBe(
      'var(--dsh-font-family-code, var(--apsis-font-mono)), var(--apsis-font-mono)',
    )

    // V2 Batch 0 acceptance state-ladder non-collision rulings (brief §8 & board #23)
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-bg-module-platform']).toBe('var(--apsis-selected)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-bg-module-platform']).not.toBe(
      DSW_TOKEN_MAPPINGS['--dsw-alias-bg-layer-2'],
    )
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-border-selected']).toBe('var(--apsis-text-dim)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-border-selected']).not.toBe(
      DSW_TOKEN_MAPPINGS['--dsw-alias-border-l4'],
    )
    // DSH 0.3.0-rc.5 new tokens (450 -> 453)
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-appearance-selected-fill']).toBe('var(--apsis-selected)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-appearance-selected-border']).toBe('var(--apsis-text-dim)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-bg-presentation-stage']).toBe('var(--apsis-canvas)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-ghost-active-fill']).toBe('var(--apsis-selected)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-ghost-active-hover']).toBe('var(--apsis-selected-hover)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-tool-bar-fill']).toBe('var(--apsis-fill-2)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-tool-bar-hover']).toBe('var(--apsis-fill-3)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-interactive-bg-hover-accent']).toBe('var(--apsis-fill-2)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-interactive-bg-hover-solid']).toBe('var(--apsis-surface-3-hover)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-alias-button-floating-hover']).toBe('var(--apsis-surface-3-hover)')

    // All darwin vibrancy tokens transparent
    for (const token of [
      '--dsw-specific-sidebar-glass-collapsed-fill',
      '--dsw-specific-sidebar-glass-collapsed-hover',
      '--dsw-specific-sidebar-glass-fill',
      '--dsw-specific-sidebar-glass-hover',
      '--dsw-specific-sidebar-tint',
      '--dsw-specific-sidebar-wash-bottom',
      '--dsw-specific-sidebar-wash-bottom-clear',
      '--dsw-specific-sidebar-wash-top',
      '--dsw-specific-sidebar-wash-top-clear',
    ]) {
      expect(DSW_TOKEN_MAPPINGS[token]).toBe('transparent')
    }
  })

  it('builds identical { light, dark } pairs for every mapped token and declares all scoped elevation overrides in host-overrides.css', () => {
    const overrides = buildApsisThemeOverrides()
    expect(Object.keys(overrides)).toEqual(Object.keys(DSW_TOKEN_MAPPINGS))
    for (const [token, pair] of Object.entries(overrides)) {
      expect(pair.light).toBe(DSW_TOKEN_MAPPINGS[token])
      expect(pair.dark).toBe(DSW_TOKEN_MAPPINGS[token])
    }

    const hostOverridesCss = stripCssComments(readFileSync(hostOverridesCssPath, 'utf8'))
    for (const [token, value] of Object.entries(DSW_SCOPED_CSS_OVERRIDES)) {
      expect(hostOverridesCss).toContain(`${token}: ${value}`)
    }
    // Verify host-overrides.css stays strictly scoped to `[data-apsis-root-shell]` and unlayered.
    expect(hostOverridesCss).not.toContain('@layer')
    expect(hostOverridesCss).toContain('[data-apsis-root-shell]')
    // Verify nested `main.conversation` root & active sticky composer seat are made transparent.
    expect(hostOverridesCss).toContain("[data-apsis-slot='main'] [data-slot='main.conversation'] > [data-phase]")
    expect(hostOverridesCss).toContain("[data-apsis-slot='main'] [data-phase='active'] [data-composer-seat]")
    // Verify active conversation scrollport applies a token-sized top mask fade strictly under `[data-apsis-root-shell]`.
    expect(hostOverridesCss).toContain(
      "[data-apsis-root-shell] [data-content-phase='active'] [data-conversation-scroll]:not([data-apsis-has-overlay='true'])",
    )
    expect(hostOverridesCss).toContain(
      'mask-image: linear-gradient(to bottom, transparent 0, var(--apsis-canvas) var(--apsis-scroll-top-fade))',
    )
    // Verify floating/fullscreen/exiting rightbar overrides `--dsh-dockkit-dock-layer` directly on `[data-sidebar-right-panel]`.
    expect(hostOverridesCss).toContain("[data-apsis-rightbar-surface='float'] [data-sidebar-right-panel]")
    expect(hostOverridesCss).toContain("[data-apsis-rightbar-exiting='float'] [data-sidebar-right-panel]")
    expect(hostOverridesCss).toContain("[data-apsis-rightbar-surface='fullscreen'] [data-sidebar-right-panel]")
    expect(hostOverridesCss).toContain('--dsh-dockkit-dock-layer: calc(var(--apsis-z-panel-float) + 1)')
    // Verify V4 glass menu shortcut contrast, V5 scoped ::selection, and V2 #5 QuestionComposer badge contrast rules.
    expect(hostOverridesCss).toContain("[data-menu-material] [role='menuitem']")
    expect(hostOverridesCss).toContain('--dsw-alias-label-caption: var(--apsis-text-dim)')
    expect(hostOverridesCss).toContain('::selection')
    expect(hostOverridesCss).toContain('background: var(--apsis-selection)')
    expect(hostOverridesCss).toContain('[data-apsis-root-shell] [data-option-line]')
    expect(hostOverridesCss).toContain('--dsw-alias-button-info-fill: var(--apsis-text)')
    // W-30: All 102 Markdown font tokens are mapped cleanly onto responsive Apsis body/code scales (no 11px code / 14px body crush).
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-markdown-base-font-size']).toBe('var(--apsis-type-body)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-markdown-h1-font-size']).toBe('var(--apsis-type-h1)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-markdown-h4-font-size']).toBe('var(--apsis-type-h4)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-markdown-code-block-font-size']).toBe('var(--apsis-type-code)')
    expect(DSW_TOKEN_MAPPINGS['--dsw-font-markdown-code-block-small-font-size']).toBe('var(--apsis-type-code)')
    expect(DSW_TOKEN_WHITELIST['--dsw-font-markdown-base']).toBeUndefined()

    // Token hygiene: no hardcoded hex/rgb/px/ms/s literals in host-overrides.css.
    expect(hostOverridesCss).not.toMatch(/#[0-9a-f]{3,8}\b/iu)
    expect(hostOverridesCss).not.toMatch(/\brgba?\(/iu)
    expect(hostOverridesCss).not.toMatch(/\b\d+(?:\.\d+)?px\b/iu)
    expect(hostOverridesCss).not.toMatch(/\b\d+(?:\.\d+)?m?s\b/iu)
  })
})
