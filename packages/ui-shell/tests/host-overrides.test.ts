import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  createUpstreamUniversalHasGuard,
  isFilesNavigatorRowActive,
  stripFilesNavigatorUniversalHas,
} from '../src/client/theme/upstream-has-guard.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(__dirname, '..')
const hostOverridesCssPath = join(pkgRoot, 'src', 'client', 'theme', 'host-overrides.css')
const hostOverridesDocPath = join(pkgRoot, 'src', 'client', 'theme', 'HOST_OVERRIDES.md')
const apsisTokensPath = join(pkgRoot, 'src', 'styles', 'tokens.css')

interface ParsedCssRule {
  readonly atRule: string | null
  readonly selectors: readonly string[]
  readonly body: string
}

interface ParsedDeclaration {
  readonly property: string
  readonly value: string
}

interface InventoryRow {
  readonly id: string
  readonly summary: string
  readonly selectors: string
  readonly upstream: string
  readonly rationale: string
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, '')
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0
  let quote: string | null = null

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote !== null) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
    } else if (ch === '[') {
      bracketDepth += 1
    } else if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1)
    } else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      parts.push(input.slice(start, i).trim())
      start = i + 1
    }
  }

  const tail = input.slice(start).trim()
  if (tail.length > 0) parts.push(tail)
  return parts
}

function parseCssRules(css: string, parentAtRule: string | null = null): ParsedCssRule[] {
  const clean = stripCssComments(css)
  const rules: ParsedCssRule[] = []
  let i = 0

  while (i < clean.length) {
    while (i < clean.length && /\s/u.test(clean[i] ?? '')) i += 1
    if (i >= clean.length) break

    const headerStart = i
    let quote: string | null = null
    while (i < clean.length) {
      const ch = clean[i]
      if (quote !== null) {
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === quote) quote = null
        i += 1
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        i += 1
        continue
      }
      if (ch === '{' || ch === ';') break
      i += 1
    }

    if (i >= clean.length) break
    if (clean[i] === ';') {
      i += 1
      continue
    }

    const header = clean.slice(headerStart, i).trim()
    i += 1 // consume '{'
    const bodyStart = i
    let depth = 1
    quote = null
    while (i < clean.length && depth > 0) {
      const ch = clean[i]
      if (quote !== null) {
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === quote) quote = null
        i += 1
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '{') {
        depth += 1
      } else if (ch === '}') {
        depth -= 1
      }
      i += 1
    }

    const body = clean.slice(bodyStart, i - 1).trim()
    if (header.startsWith('@')) {
      rules.push(...parseCssRules(body, header))
    } else if (header.length > 0) {
      const selectors = splitTopLevel(header, ',').filter(Boolean)
      rules.push({ atRule: parentAtRule, selectors, body })
    }
  }

  return rules
}

function parseDeclarations(body: string): ParsedDeclaration[] {
  const decls: ParsedDeclaration[] = []
  for (const chunk of splitTopLevel(body, ';')) {
    const colon = chunk.indexOf(':')
    if (colon === -1) continue
    const property = chunk.slice(0, colon).trim().toLowerCase()
    const value = chunk.slice(colon + 1).trim()
    if (property.length > 0) {
      decls.push({ property, value })
    }
  }
  return decls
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

function parseInventoryTable(markdown: string): InventoryRow[] {
  const rows: InventoryRow[] = []
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line.startsWith('|')) continue
    const cells = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map(cell => cell.trim())
    if (cells.length < 5) continue
    const [id, summary, selectors, upstream, rationale] = cells
    if (id === undefined || id === '#' || /^:?-{2,}:?$/u.test(id)) continue
    rows.push({
      id,
      summary: summary ?? '',
      selectors: selectors ?? '',
      upstream: upstream ?? '',
      rationale: rationale ?? '',
    })
  }
  return rows
}

function collectRuleCommentIds(rawCss: string): string[] {
  const ids: string[] = []
  for (const match of rawCss.matchAll(/\/\*\s*(\d+[a-z]?)\.\s+/gu)) {
    const id = match[1]
    if (id !== undefined) ids.push(id)
  }
  return ids
}

describe('host-overrides.css & HOST_OVERRIDES.md guardrails (Batch 0 + Batch 1)', () => {
  const rawCss = readFileSync(hostOverridesCssPath, 'utf8')
  const strippedCss = stripCssComments(rawCss)
  const rules = parseCssRules(rawCss)
  const docMarkdown = readFileSync(hostOverridesDocPath, 'utf8')
  const tokensCss = readFileSync(apsisTokensPath, 'utf8')
  const definedApsisTokens = collectDeclaredCustomProps(tokensCss, '--apsis-')

  it('scopes EVERY selector under [data-apsis-root-shell] or body[data-apsis-root-active=true] with ZERO ancestor :has() over chat stream', () => {
    expect(strippedCss).not.toContain('@layer')
    expect(strippedCss).not.toContain('body:has(')
    expect(strippedCss).not.toContain('[data-chat-flow]:has(')
    expect(strippedCss).not.toContain('[data-conversation-scroll]:not(:has(')
    expect(strippedCss).not.toContain("[data-phase='active']:not(:has(")
    expect(strippedCss).not.toContain(':not(:has([data-composer-card]))')
    expect(strippedCss).not.toContain('> :has(')
    expect(rules.length).toBeGreaterThan(25)

    const unscoped: string[] = []
    for (const rule of rules) {
      for (const selector of rule.selectors) {
        const isRootScoped =
          selector.startsWith('[data-apsis-root-shell]') ||
          selector.startsWith("body[data-apsis-root-active='true']")
        if (!isRootScoped) {
          unscoped.push(rule.atRule ? `${rule.atRule} -> ${selector}` : selector)
        }
      }
    }
    expect(unscoped).toEqual([])
  })

  it('contains ZERO CSS Module hash class names and only uses verified stable hooks', () => {
    // Reject any hashed identifier like `_a1B2c3` or `.card_9f8a2b` in rules or selectors.
    expect(strippedCss).not.toMatch(/_[A-Za-z0-9]{5,}/u)

    // Any class selector `.foo` in host-overrides.css must be an explicitly verified global class.
    // `md-code-block` & `md-table-wide`: DSH markdown global wrappers; `xterm` / `xterm-viewport`: `@xterm/xterm` globals.
    const allowedGlobalClasses = new Set(['md-code-block', 'md-table-wide', 'xterm', 'xterm-viewport'])
    const unexpectedClasses: string[] = []
    for (const rule of rules) {
      for (const selector of rule.selectors) {
        // Mask quoted attribute strings before scanning for `.className` tokens.
        const unquoted = selector.replace(/'[^']*'|"[^"]*"/gu, '""')
        for (const match of unquoted.matchAll(/\.([A-Za-z_-][A-Za-z0-9_-]*)/gu)) {
          const className = match[1]
          if (className !== undefined && !allowedGlobalClasses.has(className)) {
            unexpectedClasses.push(`.${className} in ${selector}`)
          }
        }
      }
    }
    expect(unexpectedClasses).toEqual([])
  })

  it('NEVER applies overflow: hidden or clip to [data-composer-card] (protects / overlay & liquid-gooey menu)', () => {
    const composerCardRules = rules.filter(rule =>
      rule.selectors.some(sel => /\[data-composer-card\](?:\[[^\]]+\]|::?[a-z-]+)*$/iu.test(sel)),
    )
    expect(composerCardRules.length).toBeGreaterThan(0)

    let sawExplicitVisible = false
    let sawBeamHostVisible = false
    let sawBackdropFallback = false

    for (const rule of composerCardRules) {
      const decls = parseDeclarations(rule.body)
      for (const decl of decls) {
        if (decl.property === 'overflow' || decl.property === 'overflow-x' || decl.property === 'overflow-y') {
          expect(
            /\b(hidden|clip)\b/iu.test(decl.value),
            `Forbidden ${decl.property}: ${decl.value} on ${rule.selectors.join(', ')}`,
          ).toBe(false)
          if (decl.property === 'overflow' && decl.value === 'visible') {
            if (rule.selectors.includes('[data-apsis-root-shell] [data-composer-card]')) {
              sawExplicitVisible = true
            }
            if (rule.selectors.includes("[data-apsis-root-shell] [data-composer-card][data-apsis-beam-host='true']")) {
              sawBeamHostVisible = true
            }
          }
        }
        if (
          rule.atRule?.startsWith('@supports not') &&
          decl.property === 'background' &&
          decl.value === 'var(--apsis-surface-1)'
        ) {
          sawBackdropFallback = true
        }
      }
    }

    expect(sawExplicitVisible).toBe(true)
    expect(sawBeamHostVisible).toBe(true)
    expect(sawBackdropFallback).toBe(true)
  })

  it('binds default 704px reading column without !important on --dsh-chat-content-width (preserves width drag)', () => {
    const widthDecls: ParsedDeclaration[] = []
    for (const rule of rules) {
      for (const decl of parseDeclarations(rule.body)) {
        if (decl.property === '--dsh-chat-content-width' || decl.property === '--dsh-composer-card-max-width') {
          widthDecls.push(decl)
          expect(decl.value, `${decl.property} must not use !important`).not.toMatch(/!important/iu)
        }
      }
    }

    const contentWidthRule = rules.find(rule =>
      rule.selectors.includes("[data-apsis-root-shell] [data-slot='main.conversation'] [data-conversation-content]"),
    )
    expect(contentWidthRule).toBeDefined()
    const contentWidthDecl = parseDeclarations(contentWidthRule?.body ?? '').find(
      decl => decl.property === '--dsh-chat-content-width',
    )
    expect(contentWidthDecl).toBeDefined()
    expect(contentWidthDecl?.value).toContain('--dsh-chat-user-width')
    expect(contentWidthDecl?.value).toContain('var(--apsis-read-w)')
    expect(contentWidthDecl?.value).toContain('var(--apsis-gutter-min)')
    expect(widthDecls.length).toBeGreaterThanOrEqual(2)
  })

  it('contains ZERO 0.5px hairlines, zero raw visual literals, and only valid semantic --apsis-* tokens', () => {
    expect(strippedCss).not.toContain('0.5px')
    expect(strippedCss).not.toMatch(/\b\d+(?:\.\d+)?px\b/iu)
    expect(strippedCss).not.toMatch(/\b\d+(?:\.\d+)?m?s\b/iu)
    expect(strippedCss).not.toMatch(/#[0-9a-f]{3,8}\b/iu)
    expect(strippedCss).not.toMatch(/\brgba?\(/iu)

    const unknownTokens: string[] = []
    const primitiveTokens: string[] = []
    for (const match of strippedCss.matchAll(/var\(\s*(--apsis-[a-zA-Z0-9_-]+)/gu)) {
      const ref = match[1]
      if (ref === undefined) continue
      if (ref.startsWith('--apsis-p-')) primitiveTokens.push(ref)
      if (!definedApsisTokens.has(ref)) unknownTokens.push(ref)
    }

    expect(primitiveTokens).toEqual([])
    expect(unknownTokens).toEqual([])
  })

  it('implements all shared Batch 1 DOM contracts with chat-components and frameless single-chat rules', () => {
    const findRule = (selector: string): ParsedCssRule | undefined =>
      rules.find(rule => rule.selectors.includes(selector))

    const getDeclMap = (selector: string): Record<string, string> => {
      const rule = findRule(selector)
      expect(rule, `Missing CSS rule for selector: ${selector}`).toBeDefined()
      return Object.fromEntries(parseDeclarations(rule?.body ?? '').map(d => [d.property, d.value]))
    }

    // Shared DOM contracts with chat-components (W-23: tail-anchored live orb host & native whale mutex, zero ancestor :has)
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-chat-flow][data-apsis-flow-running='true'] [data-chat-running]:not([data-apsis-tail-orb-host='true'])",
      ),
    ).toMatchObject({ display: 'none' })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-slot='conversation.chat.flow'] > [data-chat-flow-kind='turn-process'][data-apsis-turn-collapse='true']",
      ),
    ).toMatchObject({ height: '0' })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-chat-running][data-apsis-tail-orb-host='true'] > :not([data-apsis-tail-orb-portal='true'])",
      ),
    ).toMatchObject({ display: 'none' })
    expect(getDeclMap("[data-apsis-root-shell] [data-apsis-native-send-hidden='true']")).toMatchObject({
      display: 'none',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-composer-card][data-apsis-attach-active='true'] button[aria-haspopup='listbox']",
      ),
    ).toMatchObject({ display: 'none' })
    expect(
      getDeclMap("[data-apsis-root-shell] [data-slot='conversation.input.left'] > [data-apsis-attach-menu='true']"),
    ).toMatchObject({ order: '-1' })

    // Right-positioned, left-aligned-text zero-decoration frameless user & steering messages (W-30)
    for (const kind of ['user', 'steering'] as const) {
      const userBubble = getDeclMap(`[data-apsis-root-shell] [data-chat-flow-kind='${kind}'] [data-message-bubble]`)
      expect(userBubble).toMatchObject({
        background: 'transparent',
        border: 'none',
        'box-shadow': 'none',
        'border-radius': '0',
        color: 'var(--apsis-text)',
        'max-width': 'var(--apsis-user-max)',
        'text-align': 'left',
        padding: '0',
      })
    }

    // Frameless assistant prose
    const assistantProse = getDeclMap(
      "[data-apsis-root-shell] [data-chat-flow-kind='assistant-step']:not([data-chat-group-part='reasoning']) [data-slot='conversation.chat.node'] > div",
    )
    expect(assistantProse).toMatchObject({
      background: 'transparent',
      border: 'none',
      'box-shadow': 'none',
      color: 'var(--apsis-text)',
      'line-height': 'var(--apsis-leading-body)',
    })

    // Standalone code blocks
    expect(getDeclMap('[data-apsis-root-shell] .md-code-block')).toMatchObject({
      background: 'var(--apsis-code-block-fill)',
      'border-radius': 'var(--apsis-code-block-radius)',
      'box-shadow': 'var(--apsis-code-block-ring)',
    })

    // Crystal-glass composer card & warm light pool + beam dimming
    expect(getDeclMap('[data-apsis-root-shell] [data-composer-card]')).toMatchObject({
      overflow: 'visible',
      background: 'var(--apsis-glass-fill)',
      'backdrop-filter': 'var(--apsis-glass-filter)',
      'box-shadow': 'var(--apsis-glass-elevation)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-slot='main.conversation'] [data-conversation-content][data-content-phase='active']:not([data-apsis-has-overlay='true'])::before",
      ),
    ).toMatchObject({
      background: 'var(--apsis-warm-pool)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-slot='main.conversation'] [data-conversation-content][data-content-phase='active'][data-apsis-beam-on='true']::before",
      ),
    ).toMatchObject({
      opacity: 'var(--apsis-beam-pool-dim)',
    })

    // Model / reasoning pill & transparent header
    expect(
      getDeclMap("[data-apsis-root-shell] [data-slot='conversation.input.model'] button[aria-haspopup='menu']"),
    ).toMatchObject({
      background: 'var(--apsis-fill-2)',
      'border-radius': 'var(--apsis-radius-sm)',
    })
    expect(getDeclMap("[data-apsis-root-shell] [data-slot='main.conversation'] header[data-window-drag]")).toMatchObject(
      {
        background: 'transparent',
        'min-height': 'var(--apsis-head-h)',
        'border-bottom': 'none',
      },
    )
  })

  it('keeps HOST_OVERRIDES.md inventory table 100% synchronized with every rule in host-overrides.css', () => {
    const cssRuleIds = collectRuleCommentIds(rawCss)
    const inventoryRows = parseInventoryTable(docMarkdown)
    const docIds = inventoryRows.map(row => row.id)

    expect(inventoryRows.length).toBe(40)
    expect(new Set(docIds)).toEqual(new Set(cssRuleIds))
    expect(docIds.length).toBe(new Set(docIds).size)

    for (const row of inventoryRows) {
      expect(row.summary.length, `Inventory row ${row.id} missing summary`).toBeGreaterThan(4)
      expect(row.selectors.length, `Inventory row ${row.id} missing selectors`).toBeGreaterThan(6)
      expect(row.upstream.length, `Inventory row ${row.id} missing upstream reference`).toBeGreaterThan(6)
      expect(row.rationale.length, `Inventory row ${row.id} missing rationale`).toBeGreaterThan(10)
    }

    expect(docMarkdown).toContain('## 升级对账检查项')
    expect(docMarkdown).toContain('[data-composer-card]')
    expect(docMarkdown).toContain('[data-turn-process-member]')
    expect(docMarkdown).toContain('[data-message-bubble]')
    expect(docMarkdown).toContain('header[data-window-drag]')
  })

  it('implements Hero Option B (Rule 20), downward Hero overlays & opaque menu surface (Rule 25), and fullscreen transition locks (Rules 3 & 5)', () => {
    const findRule = (selector: string): ParsedCssRule | undefined =>
      rules.find(rule => rule.selectors.includes(selector))

    const getDeclMap = (selector: string): Record<string, string> => {
      const rule = findRule(selector)
      expect(rule, `Missing CSS rule for selector: ${selector}`).toBeDefined()
      return Object.fromEntries(parseDeclarations(rule?.body ?? '').map(d => [d.property, d.value]))
    }

    // Rule 3 & Rule 5: fullscreen exit + transition width/layer protection
    expect(
      getDeclMap('[data-apsis-root-shell] [data-apsis-rightbar-transition] [data-sidebar-right-panel]'),
    ).toMatchObject({
      inset: '0 !important',
      width: '100% !important',
      'max-width': '100% !important',
    })
    expect(
      getDeclMap("[data-apsis-root-shell] [data-apsis-rightbar-exiting='fullscreen'] [data-sidebar-right-panel]"),
    ).toMatchObject({
      inset: '0 !important',
      width: '100% !important',
    })
    const rule5Transition = rules.find(
      rule =>
        rule.selectors.includes('[data-apsis-root-shell] [data-apsis-rightbar-transition] [data-sidebar-right-panel]') &&
        rule.body.includes('--dsh-dockkit-dock-layer'),
    )
    expect(rule5Transition).toBeDefined()
    expect(rule5Transition?.selectors).toContain(
      "[data-apsis-root-shell] [data-apsis-rightbar-exiting='fullscreen'] [data-sidebar-right-panel]",
    )

    // Rule 20: Hero Option B (zero ancestor/div :has() -> attribute-driven in ApsisHeroFrameSlot)
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'] [data-composer-seat] [data-apsis-hero-ws-row='true']",
      ),
    ).toMatchObject({ display: 'contents' })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'] [data-composer-seat] [data-slot='conversation.hero.workspace'] > span:empty",
      ),
    ).toMatchObject({ display: 'none' })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'] [data-composer-seat] [data-apsis-hero-ws-row='true'] > [data-apsis-hero-options-wrap='true']",
      ),
    ).toMatchObject({
      order: '-1',
      width: '100%',
      'justify-content': 'center',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'] [data-composer-seat] [data-slot='conversation.composer.bar'] > [data-apsis-hero-card-wrap='true']",
      ),
    ).toMatchObject({
      order: '1',
      'z-index': 'var(--apsis-z-sticky)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'] [data-composer-seat] [data-apsis-hero-ws-row='true'] > button[aria-haspopup='menu']:first-child",
      ),
    ).toMatchObject({
      order: '2',
      'align-self': 'center',
      background: 'var(--apsis-home-pill-fill)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'][data-apsis-hero-chat-mode='true'] [data-composer-seat] [data-apsis-hero-ws-row='true'] > button[aria-haspopup='menu']:first-child:not([aria-expanded='true'])",
      ),
    ).toMatchObject({
      visibility: 'hidden',
      opacity: '0',
      'pointer-events': 'none',
    })

    // Rule 25: Hero unclip + downward `/` overlay + opaque menu surface in Hero & Active
    expect(
      getDeclMap(
        "[data-apsis-root-shell] :is([data-apsis-hero-frame='true'][data-hero='true'], [data-content-phase='hero']) [data-conversation-scroll]",
      ),
    ).toMatchObject({
      overflow: 'visible',
      'scrollbar-gutter': 'auto',
    })
    expect(getDeclMap('[data-apsis-root-shell] [data-composer-overlay]')).toMatchObject({
      'z-index': 'calc(var(--apsis-z-popover) + 1)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] :is([data-apsis-hero-frame='true'][data-hero='true'], [data-content-phase='hero']) [data-composer-overlay]",
      ),
    ).toMatchObject({
      inset: 'auto 0 0',
      height: '0',
    })
    const heroOverlayMenu = getDeclMap(
      "[data-apsis-root-shell] :is([data-apsis-hero-frame='true'][data-hero='true'], [data-content-phase='hero']) [data-composer-overlay] [data-menu-material]",
    )
    expect(heroOverlayMenu.top).toBe('calc(100% + var(--apsis-space-1))')
    expect(heroOverlayMenu.bottom).toBe('auto')
    expect(heroOverlayMenu['max-height']).toContain('--apsis-composer-below-h')
    expect(heroOverlayMenu['max-height']).toContain('--apsis-composer-overlay-hero-max-h')
    expect(getDeclMap('[data-apsis-root-shell] [data-composer-overlay] [data-menu-material]')).toMatchObject({
      '--dsw-menu-surface-fill': 'var(--apsis-lounge-overlay-fill)',
      '--dsw-specific-menu': 'var(--apsis-lounge-overlay-fill)',
      '--dsw-menu-backdrop-filter': 'var(--apsis-lounge-overlay-filter)',
    })

    // Clair aesthetic audit: antialiased root, weight-400 single-chat body prose, and Hero Chat-mode placeholder override
    const rootAntialiasRule = rules.find(
      rule =>
        rule.selectors.length === 1 &&
        rule.selectors[0] === '[data-apsis-root-shell]' &&
        rule.body.includes('-webkit-font-smoothing'),
    )
    expect(rootAntialiasRule).toBeDefined()
    expect(
      Object.fromEntries(parseDeclarations(rootAntialiasRule!.body).map(d => [d.property, d.value])),
    ).toMatchObject({
      '-webkit-font-smoothing': 'antialiased',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-chat-flow-kind='assistant-step']:not([data-chat-group-part='reasoning']) [data-slot='conversation.chat.node'] :is(p, li, td, dd):not([data-variant='think'] *)",
      ),
    ).toMatchObject({
      'font-weight': 'var(--apsis-weight-regular)',
      'line-height': 'var(--apsis-leading-body)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-chat-flow-kind='assistant-step']:not([data-chat-group-part='reasoning']) [data-slot='conversation.chat.node'] :is(p, li, td, dd):not(blockquote *):not([data-variant='think'] *)",
      ),
    ).toMatchObject({
      color: 'var(--apsis-text)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-chat-flow-kind='assistant-step']:not([data-chat-group-part='reasoning']) :is(strong, b, h1, h2, h3, h4, th):not([data-variant='think'] *)",
      ),
    ).toMatchObject({
      'font-weight': 'var(--apsis-weight-bold)',
      color: 'var(--apsis-text-strong)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] :is([data-chat-flow-kind='user'], [data-chat-flow-kind='steering'], [data-submission-echo], [data-pending-steering]) [data-message-bubble] :is(p, li)",
      ),
    ).toMatchObject({
      color: 'var(--apsis-text)',
      'font-weight': 'var(--apsis-weight-regular)',
      'line-height': 'var(--apsis-leading-body)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-slot='conversation.input.model'] button[aria-haspopup='menu']",
      ),
    ).toMatchObject({
      'font-weight': 'var(--apsis-weight-regular)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'][data-apsis-chat-placeholder][data-apsis-hero-chat-mode='true'] [data-composer-card] :is([data-composer-input], [contenteditable][data-placeholder]):not([aria-disabled='true']):not([aria-haspopup='menu']) + [data-composer-placeholder]",
      ),
    ).toMatchObject({
      display: 'block',
      'font-size': '0',
      'line-height': '0',
      color: 'transparent',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'][data-apsis-chat-placeholder][data-apsis-hero-chat-mode='true'] [data-composer-card] :is([data-composer-input], [contenteditable][data-placeholder]):not([aria-disabled='true']):not([aria-haspopup='menu']) + [data-composer-placeholder]::before",
      ),
    ).toMatchObject({
      content: 'var(--apsis-hero-chat-placeholder)',
      display: 'block',
      'font-size': 'var(--dsh-content-font-size, var(--apsis-type-md))',
      'line-height': 'var(--apsis-leading-body)',
      color: 'var(--apsis-text-faint)',
    })
  })

  it('implements W-12 floating-card flow restoration (Rule 26) and W-14 active composer-seat reading veil (Rule 2a)', () => {
    const findRule = (selector: string): ParsedCssRule | undefined =>
      rules.find(rule => rule.selectors.includes(selector))

    const getDeclMap = (selector: string): Record<string, string> => {
      const rule = findRule(selector)
      expect(rule, `Missing CSS rule for selector: ${selector}`).toBeDefined()
      return Object.fromEntries(parseDeclarations(rule?.body ?? '').map(d => [d.property, d.value]))
    }

    // W-14 + W-22 (Rule 2a): [data-composer-seat] remains transparent while ::before projects
    // the seamless floor-matched prose veil (z-index: -2) and ::after projects the unbroken
    // warm champagne pool above the veil (z-index: -1), eliminating any visible rectangular border.
    expect(
      getDeclMap("[data-apsis-root-shell] [data-apsis-slot='main'] [data-phase='active'] [data-composer-seat]"),
    ).toMatchObject({ background: 'transparent' })

    const veilDecls = getDeclMap(
      "[data-apsis-root-shell] [data-apsis-slot='main'] [data-phase='active'] [data-composer-seat]::before",
    )
    expect(veilDecls).toMatchObject({
      position: 'absolute',
      top: 'calc(var(--apsis-composer-seat-fade-h) * -1)',
      bottom: '0',
      left: '50%',
      transform: 'translateX(-50%)',
      width: 'min(100%, calc(var(--dsh-chat-content-width) + var(--apsis-space-12)))',
      background: 'var(--apsis-composer-seat-veil)',
      '-webkit-mask-image': 'var(--apsis-composer-seat-veil-mask)',
      'mask-image': 'var(--apsis-composer-seat-veil-mask)',
      'z-index': '-2',
      'pointer-events': 'none',
    })

    // Unbroken champagne warm pool layered above the prose veil and below the glass composer card
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-slot='main'] [data-phase='active']:not([data-apsis-has-overlay='true']) [data-composer-seat]::after",
      ),
    ).toMatchObject({
      position: 'absolute',
      bottom: '0',
      left: '50%',
      width: 'min(var(--apsis-warm-pool-w), 100%)',
      height: 'var(--apsis-composer-seat-pool-h)',
      background: 'var(--apsis-composer-seat-pool)',
      'z-index': '-1',
      'pointer-events': 'none',
    })

    // Streaming border-beam dim variant on the warm pool
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-slot='main'] [data-phase='active']:not([data-apsis-has-overlay='true']) [data-composer-seat][data-apsis-beam-on='true']::after",
      ),
    ).toMatchObject({
      opacity: 'var(--apsis-beam-pool-dim)',
    })

    // Hero phase MUST NOT receive the composer-seat veil
    const heroVeilRules = rules.filter(rule =>
      rule.selectors.some(sel => sel.includes("[data-phase='hero']") && sel.includes('[data-composer-seat]::before')),
    )
    expect(heroVeilRules).toEqual([])

    // W-12 (Rule 26): floating-card restores normal flow for [data-sidebar-right-panel] & docked inner wrappers
    expect(
      getDeclMap("[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-sidebar-right-panel]"),
    ).toMatchObject({
      position: 'relative',
      top: 'auto',
      right: 'auto',
      bottom: 'auto',
      width: '100% !important',
      height: 'auto',
      'max-height': 'var(--apsis-wing-float-max-h)',
      'min-height': '0',
    })

    for (const innerSelector of [
      "[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-sidebar-right-panel] > div",
      "[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-sidebar-right-panel] [data-dockkit-surface]",
      "[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-sidebar-right-panel] div:has(> [data-dockkit-host='dock'])",
      "[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-dockkit-host='dock']",
      "[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-dockkit-pane]:not([data-dockkit-float])",
    ]) {
      expect(getDeclMap(innerSelector)).toMatchObject({
        height: 'auto',
        'max-height': 'var(--apsis-wing-float-max-h)',
        'min-height': '0',
      })
    }

    for (const bodySelector of [
      "[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-dockkit-pane]:not([data-dockkit-float]) > [data-dockkit-pane-body]",
      "[data-apsis-root-shell] [data-apsis-rightbar-card-wrap='floating-card'] [data-dockkit-pane]:not([data-dockkit-float]) > [data-dockkit-pane-body] > [data-sidebar-right-tab]",
    ]) {
      expect(getDeclMap(bodySelector)).toMatchObject({
        display: 'flex',
        'flex-direction': 'column',
        flex: '0 1 auto',
        height: 'auto',
        'min-height': '0',
      })
    }

    // Detached [data-dockkit-float] windows must NEVER be overridden by floating-card flow rules
    const floatingWindowOverrides = rules.filter(rule =>
      rule.selectors.some(
        sel =>
          sel.includes("[data-apsis-rightbar-card-wrap='floating-card']") &&
          sel.includes('[data-dockkit-float]') &&
          !sel.includes(':not([data-dockkit-float])'),
      ),
    )
    expect(floatingWindowOverrides).toEqual([])
  })

  it('implements Step 5C native DSH document preview glass polish & 1px borders (Rule 27)', () => {
    const findRule = (selector: string): ParsedCssRule | undefined =>
      rules.find(rule => rule.selectors.includes(selector))

    const getDeclMap = (selector: string): Record<string, string> => {
      const rule = findRule(selector)
      expect(rule, `Missing CSS rule for selector: ${selector}`).toBeDefined()
      return Object.fromEntries(parseDeclarations(rule?.body ?? '').map(d => [d.property, d.value]))
    }

    expect(
      getDeclMap('[data-apsis-root-shell] [data-textpreview-state] > div:has(> [data-textpreview-path])'),
    ).toMatchObject({
      background: 'var(--apsis-fill-1)',
      'border-bottom': 'var(--apsis-line-width) solid var(--apsis-line-1)',
    })
    expect(getDeclMap('[data-apsis-root-shell] [data-textpreview-body]')).toMatchObject({
      background: 'transparent',
      color: 'var(--apsis-text)',
    })
    expect(getDeclMap('[data-apsis-root-shell] [data-document-frontmatter]')).toMatchObject({
      background: 'var(--apsis-fill-1)',
      border: 'var(--apsis-line-width) solid var(--apsis-line-2)',
      'border-radius': 'var(--apsis-radius-md)',
    })
  })

  it('implements W-30 uncapped process flow, transparent header, unified disclosure card & typography, and no-workspace preset suppression', () => {
    const findRule = (selector: string): ParsedCssRule | undefined =>
      rules.find(rule => rule.selectors.includes(selector))

    const getDeclMap = (selector: string): Record<string, string> => {
      const rule = findRule(selector)
      expect(rule, `Missing CSS rule for selector: ${selector}`).toBeDefined()
      return Object.fromEntries(parseDeclarations(rule?.body ?? '').map(d => [d.property, d.value]))
    }

    // Conversation header stays fully transparent even when view tabs are present (no opaque slab)
    expect(
      getDeclMap("[data-apsis-root-shell] [data-slot='main.conversation'] header[data-window-drag]:has([data-conversation-tabs])"),
    ).toMatchObject({
      background: 'transparent',
      'backdrop-filter': 'none',
      'border-bottom': 'none',
    })

    // Uncapped step-process body (no nested 400px inner scrollbar) + smooth reveal animation
    const stepBodies = rules.filter(rule =>
      rule.selectors.includes('[data-apsis-root-shell] [data-step-process-body]:not([hidden])'),
    )
    const uncappedStep = stepBodies.find(rule => rule.body.includes('max-height'))
    expect(uncappedStep).toBeDefined()
    expect(
      Object.fromEntries(parseDeclarations(uncappedStep!.body).map(d => [d.property, d.value])),
    ).toMatchObject({
      'max-height': 'none',
      overflow: 'visible',
      'mask-image': 'none',
    })

    // Expanded reasoning rows stay frameless & transparent at both header and body
    // (no opaque black bar, no box card; quiet 1px left hairline aligns with process timeline)
    expect(
      getDeclMap("[data-apsis-root-shell] [data-variant='think'][data-expanded] [data-open] [data-disclosure-header]"),
    ).toMatchObject({
      position: 'static',
      background: 'transparent',
      'backdrop-filter': 'none',
    })
    expect(
      getDeclMap("[data-apsis-root-shell] [data-variant='think'] [data-open] > div:not([data-disclosure-header])"),
    ).toMatchObject({
      background: 'transparent',
      'box-shadow': 'none',
      'border-radius': '0',
      'font-size': 'var(--apsis-type-sm)',
    })
    // Terminal & Diff retain a borderless subtle dark veil; other tool bodies remain cardless
    expect(getDeclMap('[data-apsis-root-shell] [data-tool] :is([data-terminal], [data-diff])')).toMatchObject({
      background: 'var(--apsis-tool-veil-bg)',
      border: 'none',
      'box-shadow': 'none',
    })
    expect(getDeclMap('[data-apsis-root-shell] [data-tool] :is([data-read], [data-search], [data-web])')).toMatchObject({
      background: 'transparent',
      border: 'none',
      'box-shadow': 'none',
      'border-radius': '0',
    })

    // Code blocks preserve identifiers with horizontal scroll when wrap is off/absent,
    // while honoring DSH's `data-code-wrap='true'` wrap toggle (`P2-05`).
    expect(getDeclMap('[data-apsis-root-shell] .md-code-block [data-code-block-content] pre')).toMatchObject({
      'word-break': 'normal',
      'overflow-x': 'auto',
    })
    expect(
      getDeclMap("[data-apsis-root-shell] .md-code-block:not([data-code-wrap='true']) [data-code-block-content] pre"),
    ).toMatchObject({
      'white-space': 'pre',
      'overflow-wrap': 'normal',
    })
    expect(
      getDeclMap("[data-apsis-root-shell] .md-code-block[data-code-wrap='true'] [data-code-block-content] pre"),
    ).toMatchObject({
      'white-space': 'pre-wrap',
      'overflow-wrap': 'anywhere',
    })

    // Sticky code block banner wrapper in single-chat sits below the soft top scroll fade (`P2-08`),
    // while strictly excluding Apsis's bottom fold bar (`[data-apsis-code-fold-bar]`) AND direct-child
    // Lounge code headers (`[data-code-block-banner]`) so Lounge sticky headers never turn transparent
    // or float down into scrolled code lines (UX-5).
    expect(
      getDeclMap(
        '[data-apsis-root-shell] .md-code-block > div:not([data-code-block-content]):not([data-apsis-code-fold-bar]):not([data-code-block-banner])',
      ),
    ).toMatchObject({
      top: 'var(--apsis-scroll-top-fade)',
      background: 'transparent',
    })
    expect(
      findRule(
        '[data-apsis-root-shell] .md-code-block > div:not([data-code-block-content]):not([data-apsis-code-fold-bar])',
      ),
    ).toBeUndefined()
    expect(
      getDeclMap(
        "[data-apsis-root-shell] .md-code-block[data-apsis-lounge-code-block='true'] [data-code-block-banner]",
      ),
    ).toMatchObject({
      top: '0',
      'z-index': 'calc(var(--apsis-z-room) + 1)',
      background: 'color-mix(in srgb, var(--apsis-surface-1) 88%, var(--apsis-canvas) 12%)',
      'backdrop-filter': 'none',
    })

    // Long-session containment & offscreen skipping for 100+ step process timelines & long thinking blocks
    expect(
      getDeclMap('[data-apsis-root-shell] [data-step-process-body]:not([hidden]) > [data-step-process-content] > div'),
    ).toMatchObject({
      'content-visibility': 'auto',
      contain: 'layout style',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-variant='think'] [data-open] > div:not([data-disclosure-header]) > div > div > *",
      ),
    ).toMatchObject({
      'content-visibility': 'auto',
    })
    expect(
      getDeclMap("[data-apsis-root-shell] [data-variant='think']:not([data-expanded])"),
    ).toMatchObject({
      contain: 'layout style',
      height: 'auto',
    })

    // Rule 23 hides leaked native agentPreset even in no-workspace hero state
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-hero-frame='true'][data-hero='true'] [data-composer-seat] [data-slot='conversation.hero.agentPreset']",
      ),
    ).toMatchObject({
      display: 'none',
    })

    // Rule 30: right-sidebar dockkit strip, active tab, divider & frosted float
    expect(
      getDeclMap("[data-apsis-root-shell] [data-apsis-slot='rightbar'] [data-dockkit-strip]"),
    ).toMatchObject({
      background: 'transparent',
      'border-bottom': 'var(--apsis-line-width) solid var(--apsis-line-1)',
    })
    expect(
      getDeclMap(
        "[data-apsis-root-shell] [data-apsis-slot='rightbar'] [data-dockkit-tab][aria-selected='true']:not([data-dockkit-tab-quiet])",
      ),
    ).toMatchObject({
      background: 'var(--apsis-selected)',
      color: 'var(--apsis-text-strong)',
    })
    expect(
      getDeclMap("[data-apsis-root-shell] [data-apsis-slot='rightbar'] [data-dockkit-float]"),
    ).toMatchObject({
      background: 'var(--apsis-files-popover-fill)',
      'backdrop-filter': 'var(--apsis-files-popover-filter)',
    })

    // Rule 31: ui-sidebar-terminal keeps opaque hex-backed semantic tokens for xterm contrast math
    expect(
      getDeclMap('[data-apsis-root-shell] [data-sidebar-terminal] > div:has(> .xterm)'),
    ).toMatchObject({
      background: 'var(--apsis-terminal-bg)',
      color: 'var(--apsis-terminal-fg)',
    })
    expect(getDeclMap('[data-apsis-root-shell] [data-sidebar-terminal] .xterm-viewport')).toMatchObject({
      background: 'var(--apsis-terminal-bg)',
    })
    // Verify --apsis-terminal-bg & --apsis-terminal-fg resolve directly to opaque primitives (never color-mix)
    expect(tokensCss).toMatch(/--apsis-terminal-bg:\s*var\(--apsis-p-deep\);/u)
    expect(tokensCss).toMatch(/--apsis-terminal-fg:\s*var\(--apsis-p-ink\);/u)

    // Rule 32: ui-sidebar-files removes opaque slab in whole-page mode and polishes tree guides/active row
    expect(
      getDeclMap('[data-apsis-root-shell] [data-files-navigator]:not([data-files-navigator-mode])'),
    ).toMatchObject({
      background: 'transparent',
      'border-left': '0',
    })
    expect(
      getDeclMap('[data-apsis-root-shell] [data-files-navigator][data-files-navigator-mode]'),
    ).toMatchObject({
      background: 'var(--apsis-files-popover-fill)',
      'backdrop-filter': 'var(--apsis-files-popover-filter)',
    })
    expect(getDeclMap("[data-apsis-root-shell] [data-files-entry='directory'] > ul")).toMatchObject({
      'border-left': 'var(--apsis-line-width) solid var(--apsis-files-guide-line)',
    })
    expect(
      getDeclMap("[data-apsis-root-shell] [data-files-entry='file'] > div > button[aria-current='true']"),
    ).toMatchObject({
      background: 'var(--apsis-selected)',
      color: 'var(--apsis-text-strong)',
    })

    // Rule 33: ui-subagent + ui-agent-team frosted-glass surfaces, 1px hairlines, and native modal polish
    expect(getDeclMap('[data-apsis-root-shell] [data-subagent-action] button')).toMatchObject({
      'border-radius': 'var(--apsis-radius-sm)',
      color: 'var(--apsis-text-muted)',
    })
    expect(
      getDeclMap("body[data-apsis-root-active='true'] > :not(#root)[data-subagent-panel]"),
    ).toMatchObject({
      background: 'var(--apsis-lounge-overlay-fill)',
      'backdrop-filter': 'var(--apsis-lounge-overlay-filter)',
      'border-radius': 'var(--apsis-radius-popover)',
    })
    expect(
      getDeclMap("body[data-apsis-root-active='true'] > :not(#root) [data-team-panel][data-with-members='true']"),
    ).toMatchObject({
      'border-top': 'var(--apsis-line-width) solid var(--apsis-line-1)',
    })
    expect(
      getDeclMap("body[data-apsis-root-active='true'] > :not(#root) [data-team-task] button"),
    ).toMatchObject({
      'border-radius': 'var(--apsis-radius-sm)',
      color: 'var(--apsis-text)',
    })
    expect(getDeclMap('[data-apsis-root-shell] [data-team-command] pre')).toMatchObject({
      border: 'var(--apsis-line-width) solid var(--apsis-line-1)',
      background: 'var(--apsis-code-block-fill)',
    })
    expect(
      getDeclMap(
        "body[data-apsis-root-active='true'] > :not(#root)[role='presentation'] > [role='dialog'][aria-modal='true'][data-apsis-team-disable-modal='true']",
      ),
    ).toMatchObject({
      background: 'var(--apsis-lounge-overlay-fill)',
      'backdrop-filter': 'var(--apsis-lounge-overlay-filter)',
      'border-radius': 'var(--apsis-radius-lg)',
    })
    expect(
      getDeclMap(
        "body[data-apsis-root-active='true'] > :not(#root)[role='presentation'] > [role='dialog'][aria-modal='true'][data-apsis-team-disable-modal='true'] [role='alert']",
      ),
    ).toMatchObject({
      background: 'var(--apsis-danger-fill)',
      color: 'var(--apsis-banner-danger-text)',
    })
    expect(
      getDeclMap(
        "body[data-apsis-root-active='true'] > :not(#root)[role='presentation'] > [role='dialog'][aria-modal='true'][data-apsis-team-disable-modal='true'] button:focus-visible",
      ),
    ).toMatchObject({
      outline: 'var(--apsis-focus-ring-width) solid var(--apsis-focus-ring)',
    })
    // Ordinary native Modals (e.g. RenameSession without `data-apsis-team-disable-modal`)
    // MUST NOT be matched by any Rule 33 modal selector!
    const broadModalSelectors = rules
      .flatMap(rule => rule.selectors)
      .filter(
        sel =>
          sel.includes("[role='dialog'][aria-modal='true']") &&
          !sel.includes("[data-apsis-team-disable-modal='true']"),
      )
    expect(broadModalSelectors).toEqual([])
    expect(
      getDeclMap("body[data-apsis-root-active='true'] > :not(#root) [data-apsis-model-options] [data-model-menu-pane]"),
    ).toMatchObject({
      'border-radius': 'var(--apsis-radius-sm)',
      color: 'var(--apsis-text-dim)',
    })
  })
})

describe('upstream-has-guard (DSH ui-sidebar-files UniversalBucket :has() mitigation)', () => {
  const sampleUpstreamCss =
    '.k-1LKG_page{display:flex}[data-files-navigator-row]:has(>.k-1LKG_navigator.k-1LKG_fill)>:not(.k-1LKG_navigator){visibility:hidden}@media (width<768px){[data-files-navigator-row]:has(>.k-1LKG_navigator:not(.k-1LKG_wholePage))>:not(.k-1LKG_navigator){visibility:hidden}.k-1LKG_separator{display:none}}'

  it('parks universal-subject [data-files-navigator-row]:has(...) rules while absent, restores when mounted, and leaves zero residue on dispose', () => {
    const stripped = stripFilesNavigatorUniversalHas(sampleUpstreamCss)
    expect(stripped).toContain('.k-1LKG_page{display:flex}')
    expect(stripped).toContain('.k-1LKG_separator{display:none}')
    expect(stripped).not.toContain('[data-files-navigator-row]:has(')

    let navPresent = false
    const styleEl = {
      nodeName: 'STYLE',
      textContent: sampleUpstreamCss,
      hasAttribute: () => false,
    } as unknown as HTMLStyleElement
    const fakeDoc = {
      head: {
        querySelectorAll: () => [styleEl],
      },
      querySelector: (sel: string) =>
        sel === '[data-files-navigator-row]' && navPresent ? ({} as Element) : null,
    } as unknown as Document

    const guard = createUpstreamUniversalHasGuard(fakeDoc)
    expect(styleEl.textContent).toBe(stripped)

    // Mounting [data-files-navigator-row] restores the exact original CSS byte-for-byte
    navPresent = true
    guard.sync()
    expect(styleEl.textContent).toBe(sampleUpstreamCss)

    // Unmounting parks it again
    navPresent = false
    guard.sync()
    expect(styleEl.textContent).toBe(stripped)

    // dispose() unconditionally restores byte-for-byte (zero residue on hot-disable)
    guard.dispose()
    expect(styleEl.textContent).toBe(sampleUpstreamCss)
  })

  it('automatically restores on Files open, re-stashes on close/collapse/tab-hide, handles initially-open Files, and keeps floating panes active', () => {
    const stripped = stripFilesNavigatorUniversalHas(sampleUpstreamCss)

    type ObserverEntry = {
      target: MiniEl
      options: MutationObserverInit
      callback: MutationCallback
    }
    const activeObservers = new Set<ObserverEntry>()
    const prevMO = globalThis.MutationObserver

    class MiniEl {
      readonly nodeName: string
      readonly attrs = new Map<string, string>()
      readonly children: MiniEl[] = []
      parent: MiniEl | null = null
      textContent = ''
      private readonly rootRef: { readonly root: MiniEl }

      constructor(tag: string, rootRef: { readonly root: MiniEl }) {
        this.nodeName = tag.toUpperCase()
        this.rootRef = rootRef
      }

      get isConnected(): boolean {
        let cur: MiniEl | null = this
        while (cur) {
          if (cur === this.rootRef.root) return true
          cur = cur.parent
        }
        return false
      }

      private notify(record: Partial<MutationRecord>): void {
        for (const obs of [...activeObservers]) {
          let ancestor: MiniEl | null = this
          let matched = false
          while (ancestor) {
            if (ancestor === obs.target) {
              matched = true
              break
            }
            if (!obs.options.subtree) break
            ancestor = ancestor.parent
          }
          if (!matched) continue
          if (record.type === 'attributes') {
            if (!obs.options.attributes) continue
            if (
              obs.options.attributeFilter &&
              record.attributeName &&
              !obs.options.attributeFilter.includes(record.attributeName)
            ) {
              continue
            }
          }
          obs.callback([record as MutationRecord], {} as MutationObserver)
        }
      }

      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value)
        this.notify({ type: 'attributes', attributeName: name, target: this as unknown as Node })
      }

      removeAttribute(name: string): void {
        this.attrs.delete(name)
        this.notify({ type: 'attributes', attributeName: name, target: this as unknown as Node })
      }

      hasAttribute(name: string): boolean {
        return this.attrs.has(name)
      }

      appendChild(child: MiniEl): MiniEl {
        child.parent = this
        this.children.push(child)
        this.notify({
          type: 'childList',
          addedNodes: [child] as unknown as NodeList,
          removedNodes: [] as unknown as NodeList,
        })
        return child
      }

      remove(): void {
        const p = this.parent
        if (!p) return
        const idx = p.children.indexOf(this)
        if (idx >= 0) p.children.splice(idx, 1)
        this.parent = null
        p.notify({
          type: 'childList',
          addedNodes: [] as unknown as NodeList,
          removedNodes: [this] as unknown as NodeList,
        })
      }

      matches(selector: string): boolean {
        const attrVal = /^\[([a-z0-9-]+)=['"]([^'"]+)['"]\]$/iu.exec(selector)
        if (attrVal) return this.attrs.get(attrVal[1]!) === attrVal[2]
        const attrOnly = /^\[([a-z0-9-]+)\]$/iu.exec(selector)
        if (attrOnly) return this.attrs.has(attrOnly[1]!)
        return this.nodeName === selector.toUpperCase()
      }

      closest(selector: string): MiniEl | null {
        let cur: MiniEl | null = this
        while (cur) {
          if (cur.matches(selector)) return cur
          cur = cur.parent
        }
        return null
      }

      querySelectorAll(selector: string): MiniEl[] {
        const out: MiniEl[] = []
        const walk = (node: MiniEl): void => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      }

      querySelector(selector: string): MiniEl | null {
        return this.querySelectorAll(selector)[0] ?? null
      }
    }

    class FakeMutationObserver {
      private entry: ObserverEntry | null = null
      constructor(private readonly callback: MutationCallback) {}
      observe(target: Node, options: MutationObserverInit = {}): void {
        this.disconnect()
        this.entry = { target: target as unknown as MiniEl, options, callback: this.callback }
        activeObservers.add(this.entry)
      }
      disconnect(): void {
        if (this.entry) {
          activeObservers.delete(this.entry)
          this.entry = null
        }
      }
      takeRecords(): MutationRecord[] {
        return []
      }
    }

    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      writable: true,
      value: FakeMutationObserver,
    })

    const rootRef: { root: MiniEl } = { root: null as unknown as MiniEl }
    const docRoot = new MiniEl('html', rootRef)
    rootRef.root = docRoot
    const head = docRoot.appendChild(new MiniEl('head', rootRef))
    const body = docRoot.appendChild(new MiniEl('body', rootRef))

    const fakeDoc = {
      head,
      body,
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    } as unknown as Document

    const styleEl = new MiniEl('style', rootRef)
    styleEl.textContent = sampleUpstreamCss
    head.appendChild(styleEl)

    const rightbar = new MiniEl('aside', rootRef)
    rightbar.setAttribute('data-apsis-slot', 'rightbar')
    rightbar.setAttribute('data-apsis-rightbar-surface', 'docked')

    const panel = new MiniEl('div', rootRef)
    panel.setAttribute('data-sidebar-right-panel', 'push')
    panel.setAttribute('data-sidebar-right-open', 'true')

    const tabHost = new MiniEl('div', rootRef)
    tabHost.setAttribute('data-dockkit-host', 'dock')

    const navRow = new MiniEl('div', rootRef)
    navRow.setAttribute('data-files-navigator-row', '')

    tabHost.appendChild(navRow)
    panel.appendChild(tabHost)
    rightbar.appendChild(panel)
    body.appendChild(rightbar)

    // 1. Regression check: guard initializes while Files tab is ALREADY open -> stays restored,
    //    AND rightbarObserver MUST still attach so closing/hiding it later re-stashes automatically!
    const guard = createUpstreamUniversalHasGuard(fakeDoc)
    try {
      expect(isFilesNavigatorRowActive(fakeDoc)).toBe(true)
      expect(styleEl.textContent).toBe(sampleUpstreamCss)

      // 2. Switching away to another tab sets `[hidden]` on dockkit tab host -> auto re-stash!
      tabHost.setAttribute('hidden', '')
      expect(isFilesNavigatorRowActive(fakeDoc)).toBe(false)
      expect(styleEl.textContent).toBe(stripped)

      // 3. Switching back removes `[hidden]` -> auto restore byte-for-byte!
      tabHost.removeAttribute('hidden')
      expect(isFilesNavigatorRowActive(fakeDoc)).toBe(true)
      expect(styleEl.textContent).toBe(sampleUpstreamCss)

      // 4. Collapsing rightbar drops `data-sidebar-right-open` -> auto re-stash!
      panel.removeAttribute('data-sidebar-right-open')
      rightbar.setAttribute('data-apsis-rightbar-surface', 'collapsed')
      expect(isFilesNavigatorRowActive(fakeDoc)).toBe(false)
      expect(styleEl.textContent).toBe(stripped)

      // 5. Detached `[data-dockkit-float]` window remains active even while docked column is collapsed!
      const floatHost = new MiniEl('section', rootRef)
      floatHost.setAttribute('data-dockkit-float', 'pane-float')
      const floatNavRow = new MiniEl('div', rootRef)
      floatNavRow.setAttribute('data-files-navigator-row', '')
      floatHost.appendChild(floatNavRow)
      panel.appendChild(floatHost)
      expect(isFilesNavigatorRowActive(fakeDoc)).toBe(true)
      expect(styleEl.textContent).toBe(sampleUpstreamCss)

      // 6. Closing the floating pane re-stashes immediately (docked column is still collapsed)
      floatHost.remove()
      expect(isFilesNavigatorRowActive(fakeDoc)).toBe(false)
      expect(styleEl.textContent).toBe(stripped)

      // 7. Re-opening docked panel restores; closing Files tab node unmounts & re-stashes cleanly
      rightbar.setAttribute('data-apsis-rightbar-surface', 'docked')
      panel.setAttribute('data-sidebar-right-open', 'true')
      expect(styleEl.textContent).toBe(sampleUpstreamCss)

      navRow.remove()
      expect(styleEl.textContent).toBe(stripped)

      // 8. Dynamically injected stylesheet while closed is stripped; removed stylesheet prunes cleanly
      const dynamicStyle = new MiniEl('style', rootRef)
      dynamicStyle.textContent = sampleUpstreamCss
      head.appendChild(dynamicStyle)
      expect(dynamicStyle.textContent).toBe(stripped)

      dynamicStyle.remove()
      guard.dispose()
      expect(styleEl.textContent).toBe(sampleUpstreamCss)
      expect(activeObservers.size).toBe(0)
    } finally {
      guard.dispose()
      Object.defineProperty(globalThis, 'MutationObserver', {
        configurable: true,
        writable: true,
        value: prevMO,
      })
    }
  })

  it('preserves original CSS across <style> removal/reinsertion, respects external live <style> edits, and syncs body-portaled detached floats (P2-10)', () => {
    const stripped = stripFilesNavigatorUniversalHas(sampleUpstreamCss)
    const updatedWithHas =
      '.k-1LKG_page{display:grid}[data-files-navigator-row]:has(>.k-1LKG_navigator.k-1LKG_fill)>:not(.k-1LKG_navigator){visibility:hidden}'
    const strippedUpdated = stripFilesNavigatorUniversalHas(updatedWithHas)
    const externalReplacedNoHas = '.k-1LKG_page{display:block}'

    type ObserverEntry = {
      target: MiniEl
      options: MutationObserverInit
      callback: MutationCallback
    }
    const activeObservers = new Set<ObserverEntry>()
    const prevMO = globalThis.MutationObserver

    class MiniEl {
      readonly nodeName: string
      readonly attrs = new Map<string, string>()
      readonly childNodes: MiniEl[] = []
      parentNode: MiniEl | null = null
      id = ''
      private _text = ''
      private readonly rootRef: { readonly root: MiniEl }

      constructor(tag: string, rootRef: { readonly root: MiniEl }) {
        this.nodeName = tag.toUpperCase()
        this.rootRef = rootRef
      }

      get textContent(): string {
        return this._text
      }

      set textContent(value: string) {
        this._text = value
        this.notify({ type: 'characterData', target: this as unknown as Node })
      }

      get isConnected(): boolean {
        let cur: MiniEl | null = this
        while (cur) {
          if (cur === this.rootRef.root) return true
          cur = cur.parentNode
        }
        return false
      }

      contains(other: unknown): boolean {
        let cur = other as MiniEl | null
        while (cur) {
          if (cur === this) return true
          cur = cur.parentNode
        }
        return false
      }

      private notify(record: Partial<MutationRecord>): void {
        for (const obs of [...activeObservers]) {
          let ancestor: MiniEl | null = this
          let matched = false
          while (ancestor) {
            if (ancestor === obs.target) {
              matched = true
              break
            }
            if (!obs.options.subtree) break
            ancestor = ancestor.parentNode
          }
          if (!matched) continue
          if (record.type === 'characterData' && !obs.options.characterData) continue
          if (record.type === 'attributes') {
            if (!obs.options.attributes) continue
            if (
              obs.options.attributeFilter &&
              record.attributeName &&
              !obs.options.attributeFilter.includes(record.attributeName)
            ) {
              continue
            }
          }
          obs.callback([record as MutationRecord], {} as MutationObserver)
        }
      }

      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value)
        if (name === 'id') this.id = value
        this.notify({ type: 'attributes', attributeName: name, target: this as unknown as Node })
      }

      removeAttribute(name: string): void {
        this.attrs.delete(name)
        this.notify({ type: 'attributes', attributeName: name, target: this as unknown as Node })
      }

      hasAttribute(name: string): boolean {
        return this.attrs.has(name)
      }

      appendChild(child: MiniEl): MiniEl {
        child.parentNode = this
        this.childNodes.push(child)
        this.notify({
          type: 'childList',
          addedNodes: [child] as unknown as NodeList,
          removedNodes: [] as unknown as NodeList,
        })
        return child
      }

      remove(): void {
        const p = this.parentNode
        if (!p) return
        const idx = p.childNodes.indexOf(this)
        if (idx >= 0) p.childNodes.splice(idx, 1)
        this.parentNode = null
        p.notify({
          type: 'childList',
          addedNodes: [] as unknown as NodeList,
          removedNodes: [this] as unknown as NodeList,
        })
      }

      matches(selector: string): boolean {
        for (const part of selector.split(',').map(s => s.trim())) {
          const attrVal = /^\[([a-z0-9-]+)=['"]([^'"]+)['"]\]$/iu.exec(part)
          if (attrVal && this.attrs.get(attrVal[1]!) === attrVal[2]) return true
          const attrOnly = /^\[([a-z0-9-]+)\]$/iu.exec(part)
          if (attrOnly && this.attrs.has(attrOnly[1]!)) return true
          if (this.nodeName === part.toUpperCase()) return true
        }
        return false
      }

      closest(selector: string): MiniEl | null {
        let cur: MiniEl | null = this
        while (cur) {
          if (cur.matches(selector)) return cur
          cur = cur.parentNode
        }
        return null
      }

      querySelectorAll(selector: string): MiniEl[] {
        const out: MiniEl[] = []
        const walk = (node: MiniEl): void => {
          for (const child of node.childNodes) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      }

      querySelector(selector: string): MiniEl | null {
        return this.querySelectorAll(selector)[0] ?? null
      }
    }

    class FakeMutationObserver {
      private entry: ObserverEntry | null = null
      constructor(private readonly callback: MutationCallback) {}
      observe(target: Node, options: MutationObserverInit = {}): void {
        this.disconnect()
        this.entry = { target: target as unknown as MiniEl, options, callback: this.callback }
        activeObservers.add(this.entry)
      }
      disconnect(): void {
        if (this.entry) {
          activeObservers.delete(this.entry)
          this.entry = null
        }
      }
      takeRecords(): MutationRecord[] {
        return []
      }
    }

    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      writable: true,
      value: FakeMutationObserver,
    })

    const rootRef: { root: MiniEl } = { root: null as unknown as MiniEl }
    const docRoot = new MiniEl('html', rootRef)
    rootRef.root = docRoot
    const head = docRoot.appendChild(new MiniEl('head', rootRef))
    const body = docRoot.appendChild(new MiniEl('body', rootRef))
    const appRoot = new MiniEl('div', rootRef)
    appRoot.setAttribute('id', 'root')
    const rightbar = new MiniEl('aside', rootRef)
    rightbar.setAttribute('data-apsis-slot', 'rightbar')
    appRoot.appendChild(rightbar)
    body.appendChild(appRoot)

    const fakeDoc = {
      head,
      body,
      querySelector: (sel: string) => docRoot.querySelector(sel),
      querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    } as unknown as Document

    const styleEl = new MiniEl('style', rootRef)
    styleEl.textContent = sampleUpstreamCss
    head.appendChild(styleEl)

    const guard = createUpstreamUniversalHasGuard(fakeDoc)
    try {
      expect(styleEl.textContent).toBe(stripped)

      // 1. Removing a parked <style> restores its original rules BEFORE untracking,
      //    so reinserting that same node starts clean with zero permanent loss!
      styleEl.remove()
      expect(styleEl.textContent).toBe(sampleUpstreamCss)

      head.appendChild(styleEl)
      expect(styleEl.textContent).toBe(stripped)

      // 2. External live edit containing new CSS + :has() refreshes the baseline (no stale clobber on restore)
      styleEl.textContent = updatedWithHas
      expect(styleEl.textContent).toBe(strippedUpdated)

      // 3. Body-portaled detached [data-dockkit-float] outside rightbar triggers restore on open & re-stash on close
      const portaledFloat = new MiniEl('section', rootRef)
      portaledFloat.setAttribute('data-dockkit-float', 'float-portal-1')
      const floatRow = new MiniEl('div', rootRef)
      floatRow.setAttribute('data-files-navigator-row', '')
      portaledFloat.appendChild(floatRow)
      body.appendChild(portaledFloat)
      expect(styleEl.textContent).toBe(updatedWithHas)

      // Closing the navigator row inside the body-portaled float re-stashes immediately
      floatRow.remove()
      expect(styleEl.textContent).toBe(strippedUpdated)

      // Removing the float cleans up its observer
      portaledFloat.remove()

      // 4. External script replaces parked <style> with CSS that has no :has() -> guard untracks & never clobbers on dispose
      styleEl.textContent = externalReplacedNoHas
      expect(styleEl.textContent).toBe(externalReplacedNoHas)
      guard.dispose()
      expect(styleEl.textContent).toBe(externalReplacedNoHas)
      expect(activeObservers.size).toBe(0)
    } finally {
      guard.dispose()
      Object.defineProperty(globalThis, 'MutationObserver', {
        configurable: true,
        writable: true,
        value: prevMO,
      })
    }
  })

  it('never resurrects an externally deleted :has() rule even when textContent matches entry.stripped (P2-10 sync & async MO)', async () => {
    const stripped = stripFilesNavigatorUniversalHas(sampleUpstreamCss)
    const updatedWithHas =
      '.k-1LKG_page{display:grid}[data-files-navigator-row]:has(>.k-1LKG_navigator.k-1LKG_fill)>:not(.k-1LKG_navigator){visibility:hidden}'
    const strippedUpdated = stripFilesNavigatorUniversalHas(updatedWithHas)

    // Realistic async-microtask MutationObserver with real `takeRecords()` queue draining
    type AsyncObserverEntry = {
      target: AsyncMiniEl
      options: MutationObserverInit
      callback: MutationCallback
      queue: MutationRecord[]
      scheduled: boolean
      observer: AsyncFakeMutationObserver
    }
    const activeObservers = new Set<AsyncObserverEntry>()
    const prevMO = globalThis.MutationObserver

    class AsyncMiniEl {
      readonly nodeName: string
      readonly attrs = new Map<string, string>()
      readonly childNodes: AsyncMiniEl[] = []
      parentNode: AsyncMiniEl | null = null
      id = ''
      private _text = ''
      private readonly rootRef: { readonly root: AsyncMiniEl }

      constructor(tag: string, rootRef: { readonly root: AsyncMiniEl }) {
        this.nodeName = tag.toUpperCase()
        this.rootRef = rootRef
      }

      get textContent(): string {
        return this._text
      }

      set textContent(value: string) {
        this._text = value
        // Real DOM `textContent = ...` always replaces the child Text node and queues a childList record,
        // even when the new string happens to match the previous text value.
        this.enqueue({ type: 'childList', target: this as unknown as Node })
      }

      get isConnected(): boolean {
        let cur: AsyncMiniEl | null = this
        while (cur) {
          if (cur === this.rootRef.root) return true
          cur = cur.parentNode
        }
        return false
      }

      contains(other: unknown): boolean {
        let cur = other as AsyncMiniEl | null
        while (cur) {
          if (cur === this) return true
          cur = cur.parentNode
        }
        return false
      }

      private enqueue(record: Partial<MutationRecord>): void {
        for (const obs of [...activeObservers]) {
          let ancestor: AsyncMiniEl | null = this
          let matched = false
          while (ancestor) {
            if (ancestor === obs.target) {
              matched = true
              break
            }
            if (!obs.options.subtree) break
            ancestor = ancestor.parentNode
          }
          if (!matched) continue
          if (record.type === 'childList' && !obs.options.childList) continue
          obs.queue.push(record as MutationRecord)
          if (!obs.scheduled) {
            obs.scheduled = true
            queueMicrotask(() => {
              obs.scheduled = false
              if (!activeObservers.has(obs) || obs.queue.length === 0) return
              const batch = obs.queue.splice(0)
              obs.callback(batch, obs.observer as unknown as MutationObserver)
            })
          }
        }
      }

      hasAttribute(name: string): boolean {
        return this.attrs.has(name)
      }

      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value)
        if (name === 'id') this.id = value
      }

      appendChild(child: AsyncMiniEl): AsyncMiniEl {
        child.parentNode = this
        this.childNodes.push(child)
        this.enqueue({
          type: 'childList',
          addedNodes: [child] as unknown as NodeList,
          removedNodes: [] as unknown as NodeList,
        })
        return child
      }

      remove(): void {
        const p = this.parentNode
        if (!p) return
        const idx = p.childNodes.indexOf(this)
        if (idx >= 0) p.childNodes.splice(idx, 1)
        this.parentNode = null
        p.enqueue({
          type: 'childList',
          addedNodes: [] as unknown as NodeList,
          removedNodes: [this] as unknown as NodeList,
        })
      }

      matches(selector: string): boolean {
        for (const part of selector.split(',').map(s => s.trim())) {
          const attrVal = /^\[([a-z0-9-]+)=['"]([^'"]+)['"]\]$/iu.exec(part)
          if (attrVal && this.attrs.get(attrVal[1]!) === attrVal[2]) return true
          const attrOnly = /^\[([a-z0-9-]+)\]$/iu.exec(part)
          if (attrOnly && this.attrs.has(attrOnly[1]!)) return true
          if (this.nodeName === part.toUpperCase()) return true
        }
        return false
      }

      closest(selector: string): AsyncMiniEl | null {
        let cur: AsyncMiniEl | null = this
        while (cur) {
          if (cur.matches(selector)) return cur
          cur = cur.parentNode
        }
        return null
      }

      querySelectorAll(selector: string): AsyncMiniEl[] {
        const out: AsyncMiniEl[] = []
        const walk = (node: AsyncMiniEl): void => {
          for (const child of node.childNodes) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      }

      querySelector(selector: string): AsyncMiniEl | null {
        return this.querySelectorAll(selector)[0] ?? null
      }
    }

    class AsyncFakeMutationObserver {
      private entry: AsyncObserverEntry | null = null
      constructor(private readonly callback: MutationCallback) {}
      observe(target: Node, options: MutationObserverInit = {}): void {
        this.disconnect()
        this.entry = {
          target: target as unknown as AsyncMiniEl,
          options,
          callback: this.callback,
          queue: [],
          scheduled: false,
          observer: this,
        }
        activeObservers.add(this.entry)
      }
      disconnect(): void {
        if (this.entry) {
          this.entry.queue.length = 0
          activeObservers.delete(this.entry)
          this.entry = null
        }
      }
      takeRecords(): MutationRecord[] {
        if (!this.entry) return []
        return this.entry.queue.splice(0)
      }
    }

    Object.defineProperty(globalThis, 'MutationObserver', {
      configurable: true,
      writable: true,
      value: AsyncFakeMutationObserver,
    })

    const flushMicrotasks = async (): Promise<void> => {
      await Promise.resolve()
      await Promise.resolve()
    }

    const makeHarness = (initialCss: string) => {
      const rootRef: { root: AsyncMiniEl } = { root: null as unknown as AsyncMiniEl }
      const docRoot = new AsyncMiniEl('html', rootRef)
      rootRef.root = docRoot
      const head = docRoot.appendChild(new AsyncMiniEl('head', rootRef))
      const body = docRoot.appendChild(new AsyncMiniEl('body', rootRef))
      const styleEl = new AsyncMiniEl('style', rootRef)
      styleEl.textContent = initialCss
      head.appendChild(styleEl)
      const doc = {
        head,
        body,
        querySelector: (sel: string) => docRoot.querySelector(sel),
        querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
      } as unknown as Document
      return { rootRef, head, styleEl, doc }
    }

    try {
      // Case A: Untouched parked <style> + self-write re-strip after external HMR edit STILL restores on dispose
      const h1 = makeHarness(sampleUpstreamCss)
      const g1 = createUpstreamUniversalHasGuard(h1.doc)
      await flushMicrotasks()
      expect(h1.styleEl.textContent).toBe(stripped)

      // External HMR updates CSS (still contains :has()) -> guard re-strips & drains its own record via takeRecords()
      h1.styleEl.textContent = updatedWithHas
      await flushMicrotasks()
      expect(h1.styleEl.textContent).toBe(strippedUpdated)

      // Because the re-strip was a self-write (not external), dispose() MUST restore `updatedWithHas`!
      g1.dispose()
      expect(h1.styleEl.textContent).toBe(updatedWithHas)

      // Case B: External HMR deletes *exactly* the parked :has() rule so textContent === entry.stripped ->
      // after microtask delivery, guard untracks it and dispose() MUST NOT resurrect the deleted :has() rule!
      const h2 = makeHarness(sampleUpstreamCss)
      const g2 = createUpstreamUniversalHasGuard(h2.doc)
      await flushMicrotasks()
      expect(h2.styleEl.textContent).toBe(stripped)

      h2.styleEl.textContent = stripped
      await flushMicrotasks()
      g2.dispose()
      expect(h2.styleEl.textContent).toBe(stripped)

      // Case C: Same-tick race — external HMR deletes *exactly* the :has() rule (`textContent = stripped`)
      // and dispose() runs synchronously BEFORE microtasks flush -> pending takeRecords() detects the external edit!
      const h3 = makeHarness(sampleUpstreamCss)
      const g3 = createUpstreamUniversalHasGuard(h3.doc)
      await flushMicrotasks()
      expect(h3.styleEl.textContent).toBe(stripped)

      h3.styleEl.textContent = stripped
      g3.dispose()
      expect(h3.styleEl.textContent).toBe(stripped)

      // Case D: Same-tick sync() while Files stays closed also detects pending external deletion & untracks cleanly
      const h4 = makeHarness(sampleUpstreamCss)
      const g4 = createUpstreamUniversalHasGuard(h4.doc)
      await flushMicrotasks()
      expect(h4.styleEl.textContent).toBe(stripped)

      h4.styleEl.textContent = stripped
      g4.sync()
      await flushMicrotasks()
      g4.dispose()
      expect(h4.styleEl.textContent).toBe(stripped)

      // Case E (Codex Round 3 repro): Same-tick external delete (`textContent = stripped`) + `remove()`
      // on an initial `<style>` where `styleObserver` fires before `headObserver` -> detached node
      // MUST NOT resurrect `sampleUpstreamCss`, nor after reinsertion and `dispose()`!
      const h5 = makeHarness(sampleUpstreamCss)
      const g5 = createUpstreamUniversalHasGuard(h5.doc)
      await flushMicrotasks()
      expect(h5.styleEl.textContent).toBe(stripped)

      h5.styleEl.textContent = stripped
      h5.styleEl.remove()
      await flushMicrotasks()
      expect(h5.styleEl.textContent).toBe(stripped)

      h5.head.appendChild(h5.styleEl)
      await flushMicrotasks()
      expect(h5.styleEl.textContent).toBe(stripped)
      g5.dispose()
      expect(h5.styleEl.textContent).toBe(stripped)

      // Case F: Reverse observer delivery order (dynamically appended `<style>`, so `headObserver`
      // fires before `styleObserver`): same-tick external delete + `remove()` + reinsert + `dispose()`
      const h6 = makeHarness('.other{color:inherit}')
      const g6 = createUpstreamUniversalHasGuard(h6.doc)
      await flushMicrotasks()
      const dynStyle = new AsyncMiniEl('style', h6.rootRef)
      dynStyle.textContent = sampleUpstreamCss
      h6.head.appendChild(dynStyle)
      await flushMicrotasks()
      expect(dynStyle.textContent).toBe(stripped)

      dynStyle.textContent = stripped
      dynStyle.remove()
      await flushMicrotasks()
      expect(dynStyle.textContent).toBe(stripped)

      h6.head.appendChild(dynStyle)
      await flushMicrotasks()
      g6.dispose()
      expect(dynStyle.textContent).toBe(stripped)

      // Case G: Pure removal WITHOUT external edit under async MO still restores `sampleUpstreamCss`,
      // so reinserting the untouched `<style>` cleanly re-parks and later restores on `dispose()`.
      const h7 = makeHarness(sampleUpstreamCss)
      const g7 = createUpstreamUniversalHasGuard(h7.doc)
      await flushMicrotasks()
      expect(h7.styleEl.textContent).toBe(stripped)

      h7.styleEl.remove()
      await flushMicrotasks()
      expect(h7.styleEl.textContent).toBe(sampleUpstreamCss)

      h7.head.appendChild(h7.styleEl)
      await flushMicrotasks()
      expect(h7.styleEl.textContent).toBe(stripped)
      g7.dispose()
      expect(h7.styleEl.textContent).toBe(sampleUpstreamCss)
      expect(activeObservers.size).toBe(0)
    } finally {
      Object.defineProperty(globalThis, 'MutationObserver', {
        configurable: true,
        writable: true,
        value: prevMO,
      })
    }
  })
})
