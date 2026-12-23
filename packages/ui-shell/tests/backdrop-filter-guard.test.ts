import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve, sep } from 'node:path'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  getLoungeArchiveBridgeSnapshot,
  isLoungeRoomArchived,
  loungeArchiveBridgeStore,
  publishLoungeArchiveBridge,
  resetLoungeArchiveBridge,
} from '../src/client/chat/apsis-stores.js'
import { createShellTranslator } from '../src/client/i18n.js'
import { ApsisLeftRail } from '../src/client/navigation/ApsisLeftRail.js'
import {
  isChatStreamCodeBlock,
  isLoungeChatCodeBlock,
  isSingleChatCodeBlock,
} from '../src/client/prism/long-code-fold.js'
import {
  resolveHostArchivedSessionIdsForUnarchive,
  resolveHostSessionIdForArchive,
  useSpatialShellBridge,
  type SpatialShellContextLike,
} from '../src/client/shell/ApsisSpatialBridge.js'
import { createApsisLayoutStore, type HostObservable } from '../src/client/shell/layout-store.js'

const pkgRoot = resolve(__dirname, '..')
const repoRoot = resolve(pkgRoot, '..', '..')
const packagesRoot = resolve(repoRoot, 'packages')

interface LightningCssDeclaration {
  readonly property: string
  readonly vendorPrefix?: readonly string[]
  readonly value?: {
    readonly type?: string
    readonly propertyId?: {
      readonly property?: string
      readonly vendor_prefix?: readonly string[]
    }
  }
}

interface LightningCssDeclarationBlock {
  readonly declarations?: readonly LightningCssDeclaration[]
  readonly importantDeclarations?: readonly LightningCssDeclaration[]
}

interface LightningCssRuleNode {
  readonly type: string
  readonly value?: {
    readonly declarations?: LightningCssDeclarationBlock
    readonly loc?: { readonly line?: number; readonly column?: number }
  }
}

interface LightningCssModule {
  transform(options: {
    readonly filename: string
    readonly code: Uint8Array
    readonly minify?: boolean
    readonly cssModules?: boolean | { readonly pattern?: string }
    readonly visitor?: {
      readonly Rule?: (rule: LightningCssRuleNode) => void
    }
  }): { readonly code: Uint8Array }
}

const require = createRequire(import.meta.url)
const { transform: transformCss } = require('lightningcss') as LightningCssModule

const IGNORED_DIRS = new Set(['node_modules', 'lib', 'dist', '.git'])

function walkCssFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkCssFiles(full, out)
    } else if (entry.name.endsWith('.css')) {
      out.push(full)
    }
  }
  return out
}

function toPosix(p: string): string {
  return p.split(sep).join('/')
}

type BackdropFilterKind = 'standard' | 'webkit'

function classifyBackdropFilterDecl(decl: LightningCssDeclaration): BackdropFilterKind | null {
  if (decl.property === 'backdrop-filter') {
    const prefixes = decl.vendorPrefix ?? []
    if (prefixes.length === 0) return 'standard'
    if (prefixes.includes('webkit')) return 'webkit'
    return null
  }
  if (decl.property === 'unparsed') {
    const propId = decl.value?.propertyId
    if (propId?.property === 'backdrop-filter') {
      const prefixes = propId.vendor_prefix ?? []
      if (prefixes.length === 0) return 'standard'
      if (prefixes.includes('webkit')) return 'webkit'
    }
  }
  return null
}

function isNonNoneBackdropFilterDecl(decl: LightningCssDeclaration): boolean {
  if (decl.property === 'backdrop-filter') {
    return decl.value?.type !== 'none'
  }
  if (decl.property === 'unparsed') {
    return decl.value?.propertyId?.property === 'backdrop-filter'
  }
  return false
}

export interface BackdropFilterViolation {
  readonly file: string
  readonly line: number
  readonly reason: string
}

export interface BackdropFilterAuditSummary {
  readonly violations: readonly BackdropFilterViolation[]
  /** Number of declaration blocks retaining a standard `backdrop-filter` declaration. */
  readonly standardRuleCount: number
  /** Number of declaration blocks retaining a non-`none` standard `backdrop-filter` declaration. */
  readonly activeStandardRuleCount: number
}

/**
 * Parses CSS using Lightning CSS's full AST (covering `@layer`, `@media`, `@supports`,
 * CSS Nesting / `nested-declarations`, and `!important` blocks) and flags any rule block where:
 * - `-webkit-backdrop-filter` appears WITHOUT a standard `backdrop-filter` declaration, OR
 * - `-webkit-backdrop-filter` appears AFTER standard `backdrop-filter` (which causes
 *   Lightning CSS minification to strip standard `backdrop-filter` and break Chromium/Electron).
 */
export function auditBackdropFilterWithAst(
  cssText: string,
  fileLabel: string,
): BackdropFilterAuditSummary {
  const violations: BackdropFilterViolation[] = []
  let standardRuleCount = 0
  let activeStandardRuleCount = 0

  const inspectList = (
    decls: readonly LightningCssDeclaration[] | undefined,
    line: number,
    scopeLabel: string,
  ): void => {
    if (!decls || decls.length === 0) return
    let lastWebkitIdx = -1
    let lastStandardIdx = -1
    let lastStandardDecl: LightningCssDeclaration | null = null

    decls.forEach((decl, idx) => {
      const kind = classifyBackdropFilterDecl(decl)
      if (kind === 'webkit') {
        lastWebkitIdx = idx
      } else if (kind === 'standard') {
        lastStandardIdx = idx
        lastStandardDecl = decl
      }
    })

    if (lastStandardIdx !== -1 && lastStandardDecl) {
      standardRuleCount += 1
      if (isNonNoneBackdropFilterDecl(lastStandardDecl)) {
        activeStandardRuleCount += 1
      }
    }

    if (lastWebkitIdx === -1) return

    if (lastStandardIdx === -1) {
      violations.push({
        file: fileLabel,
        line,
        reason: `bare "-webkit-backdrop-filter" without standard "backdrop-filter" (${scopeLabel})`,
      })
    } else if (lastWebkitIdx > lastStandardIdx) {
      violations.push({
        file: fileLabel,
        line,
        reason: `"-webkit-backdrop-filter" appears after standard "backdrop-filter" (${scopeLabel}; lightningcss will drop standard backdrop-filter)`,
      })
    }
  }

  transformCss({
    filename: fileLabel,
    code: Buffer.from(cssText),
    minify: false,
    visitor: {
      Rule(rule) {
        if (rule.type !== 'style' && rule.type !== 'nested-declarations') return
        const block = rule.value?.declarations
        if (!block) return
        const line = (rule.value?.loc?.line ?? 0) + 1
        inspectList(block.declarations, line, rule.type)
        inspectList(block.importantDeclarations, line, `${rule.type} !important`)
      },
    },
  })

  return { violations, standardRuleCount, activeStandardRuleCount }
}

export function findBackdropFilterOrderViolations(
  cssText: string,
  fileLabel: string,
): BackdropFilterViolation[] {
  return [...auditBackdropFilterWithAst(cssText, fileLabel).violations]
}

/**
 * Extracts `registerStyle("<id>", "<css>", ...)` entries emitted by `normalize-client-banner.mjs`.
 */
export function extractRegisteredStylesFromBundle(
  bundleJs: string,
): readonly { readonly id: string; readonly css: string }[] {
  const entries: { readonly id: string; readonly css: string }[] = []
  const marker = 'registerStyle('
  let pos = 0

  const readJsonString = (start: number): { readonly value: string; readonly end: number } | null => {
    if (bundleJs[start] !== '"') return null
    let i = start + 1
    while (i < bundleJs.length) {
      const ch = bundleJs[i]!
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') {
        const raw = bundleJs.slice(start, i + 1)
        try {
          return { value: JSON.parse(raw) as string, end: i + 1 }
        } catch {
          return null
        }
      }
      i += 1
    }
    return null
  }

  while (true) {
    const idx = bundleJs.indexOf(marker, pos)
    if (idx === -1) break
    let cursor = idx + marker.length
    while (cursor < bundleJs.length && /\s/.test(bundleJs[cursor]!)) cursor += 1
    const idStr = readJsonString(cursor)
    if (!idStr) {
      pos = idx + marker.length
      continue
    }
    cursor = idStr.end
    while (cursor < bundleJs.length && /[\s,]/.test(bundleJs[cursor]!)) cursor += 1
    const cssStr = readJsonString(cursor)
    if (!cssStr) {
      pos = idStr.end
      continue
    }
    entries.push({ id: idStr.value, css: cssStr.value })
    pos = cssStr.end
  }

  return entries
}

const CRITICAL_GLASS_STYLESHEET_IDS = [
  '@apsis-ai/ui-shell/src/client/memory-page/components/MemoryPageShared.module.css',
  '@apsis-ai/ui-shell/src/client/lounge/components/LoungeComposer.module.css',
  '@apsis-ai/ui-shell/src/client/lounge/components/LoungeMessageStream.module.css',
  '@apsis-ai/ui-shell/src/client/lounge/components/LoungeRoomDrawer.module.css',
  '@apsis-ai/ui-shell/src/client/lounge/components/LoungeShared.module.css',
  '@apsis-ai/ui-shell/src/client/artifacts/ArtifactCanvasTab.module.css',
  '@apsis-ai/ui-shell/src/client/chat/ApsisEditPromptAction.module.css',
  '@apsis-ai/ui-shell/src/client/chat/ComposerFxBridge.module.css',
  '@apsis-ai/ui-shell/src/client/shared/AiCreateSplitButton.module.css',
  '@apsis-ai/ui-shell/src/client/shared/FieldHelpTip.module.css',
  '@apsis-ai/ui-shell/src/client/settings/components/ModelsSection.module.css',
  '@apsis-ai/ui-shell/src/client/wing/ApsisBtwCard.module.css',
  '@apsis-ai/ui-shell/src/client/wing/ApsisRightbarGuide.module.css',
  '@apsis-ai/ui-shell/src/client/shell/ApsisShellFrame.module.css',
  '@apsis-ai/ui-shell/src/client/navigation/ApsisLeftRail.module.css',
  '@apsis-ai/ui-shell/src/client/theme/host-overrides.css',
] as const

describe('P0-2 backdrop-filter guard (AST source order + lightningcss retention + strict built bundle)', () => {
  it('detects reversed, bare, !important, and CSS-nested backdrop-filter violations via Lightning CSS AST', () => {
    const brokenCases: readonly [string, string][] = [
      [
        'reversed-var',
        `.panel { background: var(--apsis-lounge-overlay-fill); backdrop-filter: var(--apsis-lounge-overlay-filter); -webkit-backdrop-filter: var(--apsis-lounge-overlay-filter); }`,
      ],
      [
        'nested-bare-after-child',
        `.a { & .b { color: red } -webkit-backdrop-filter: var(--x); }`,
      ],
      [
        'nested-reversed-var',
        `.a { & .b { color: red } backdrop-filter: var(--x); -webkit-backdrop-filter: var(--x); }`,
      ],
      [
        'nested-reversed-blur',
        `.a { & .b { color: red } backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); }`,
      ],
      [
        'nested-split-across-child',
        `.a { backdrop-filter: var(--x); & .b { color: red } -webkit-backdrop-filter: var(--x); }`,
      ],
      [
        'important-reversed',
        `.panel { backdrop-filter: var(--x) !important; -webkit-backdrop-filter: var(--x) !important; }`,
      ],
    ]

    for (const [label, css] of brokenCases) {
      const sourceAudit = auditBackdropFilterWithAst(css, `${label}.module.css`)
      expect(sourceAudit.violations.length, `expected AST source violation for ${label}`).toBeGreaterThanOrEqual(1)

      const compiled = transformCss({
        filename: `${label}.module.css`,
        code: Buffer.from(css),
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      }).code.toString()
      const compiledAudit = auditBackdropFilterWithAst(compiled, `compiled:${label}.css`)
      expect(compiledAudit.violations.length, `expected compiled violation for ${label}`).toBeGreaterThanOrEqual(1)
    }

    const fixedNestedCss = `
      .panel {
        & .child { color: var(--apsis-text); }
        background: var(--apsis-lounge-overlay-fill);
        -webkit-backdrop-filter: var(--apsis-lounge-overlay-filter);
        backdrop-filter: var(--apsis-lounge-overlay-filter);
      }
    `
    const fixedSource = auditBackdropFilterWithAst(fixedNestedCss, 'fixed-nested.module.css')
    expect(fixedSource.violations).toEqual([])
    expect(fixedSource.standardRuleCount).toBe(1)
    expect(fixedSource.activeStandardRuleCount).toBe(1)

    const compiledFixed = transformCss({
      filename: 'fixed-nested.module.css',
      code: Buffer.from(fixedNestedCss),
      cssModules: { pattern: '[hash]_[local]' },
      minify: true,
    }).code.toString()
    const fixedCompiled = auditBackdropFilterWithAst(compiledFixed, 'compiled-fixed.css')
    expect(fixedCompiled.violations).toEqual([])
    expect(fixedCompiled.standardRuleCount).toBe(1)
    expect(fixedCompiled.activeStandardRuleCount).toBe(1)
  })

  it('enforces -webkit-backdrop-filter before standard backdrop-filter across all package CSS sources via AST', () => {
    const cssFiles = walkCssFiles(packagesRoot)
    expect(cssFiles.length).toBeGreaterThan(20)

    const violations: BackdropFilterViolation[] = []
    let totalStandardRules = 0

    for (const absPath of cssFiles) {
      const source = readFileSync(absPath, 'utf8')
      if (!source.includes('backdrop-filter')) continue
      const rel = toPosix(relative(repoRoot, absPath))
      const summary = auditBackdropFilterWithAst(source, rel)
      violations.push(...summary.violations)
      totalStandardRules += summary.standardRuleCount
    }

    expect(totalStandardRules).toBeGreaterThan(20)
    expect(
      violations,
      violations.map(v => `${v.file}:${v.line} — ${v.reason}`).join('\n'),
    ).toEqual([])
  })

  it('verifies lightningcss minification preserves 100% of standard backdrop-filter declarations across every ui-shell stylesheet', () => {
    const uiShellSrcRoot = resolve(pkgRoot, 'src')
    const cssFiles = walkCssFiles(uiShellSrcRoot)
    expect(cssFiles.length).toBeGreaterThan(10)

    const violations: BackdropFilterViolation[] = []
    const retentionMismatches: string[] = []

    for (const absPath of cssFiles) {
      const source = readFileSync(absPath, 'utf8')
      if (!source.includes('backdrop-filter')) continue
      const rel = toPosix(relative(pkgRoot, absPath))
      const sourceAudit = auditBackdropFilterWithAst(source, `source:${rel}`)
      violations.push(...sourceAudit.violations)

      const isModule = absPath.endsWith('.module.css')
      const { code } = transformCss({
        filename: `@apsis-ai/ui-shell/${rel}`,
        code: Buffer.from(source),
        ...(isModule ? { cssModules: { pattern: '[hash]_[local]' } } : {}),
        minify: true,
      })
      const compiledAudit = auditBackdropFilterWithAst(code.toString(), `compiled:${rel}`)
      violations.push(...compiledAudit.violations)

      if (
        compiledAudit.standardRuleCount < sourceAudit.standardRuleCount ||
        compiledAudit.activeStandardRuleCount < sourceAudit.activeStandardRuleCount
      ) {
        retentionMismatches.push(
          `${rel}: standard rules ${sourceAudit.standardRuleCount} -> ${compiledAudit.standardRuleCount}, active ${sourceAudit.activeStandardRuleCount} -> ${compiledAudit.activeStandardRuleCount}`,
        )
      }
    }

    expect(
      violations,
      violations.map(v => `${v.file}:${v.line} — ${v.reason}`).join('\n'),
    ).toEqual([])
    expect(retentionMismatches, retentionMismatches.join('\n')).toEqual([])
  })

  it('strictly verifies fresh built client.browser.js retains standard backdrop-filter across all critical glass stylesheets', () => {
    const fakeBundle = [
      `registerStyle("@apsis-ai/ui-shell/a.css", ".ok{backdrop-filter:var(--apsis-glass-filter)}", { prepend: false });`,
      `registerStyle("@apsis-ai/ui-shell/b.css", ".bad{-webkit-backdrop-filter:var(--apsis-glass-filter)}", { prepend: false });`,
    ].join('\n')
    const extracted = extractRegisteredStylesFromBundle(fakeBundle)
    expect(extracted).toHaveLength(2)
    expect(findBackdropFilterOrderViolations(extracted[0]!.css, extracted[0]!.id)).toEqual([])
    expect(findBackdropFilterOrderViolations(extracted[1]!.css, extracted[1]!.id)).toHaveLength(1)

    const bundlePath = resolve(pkgRoot, 'lib', 'client.browser.js')
    expect(
      existsSync(bundlePath),
      'Missing built packages/ui-shell/lib/client.browser.js; run pnpm --filter @apsis-ai/ui-shell build',
    ).toBe(true)

    const bundleMtime = statSync(bundlePath).mtimeMs
    const newestCss = walkCssFiles(resolve(pkgRoot, 'src')).reduce<{
      readonly file: string
      readonly mtimeMs: number
    }>(
      (latest, file) => {
        const mtimeMs = statSync(file).mtimeMs
        return mtimeMs > latest.mtimeMs ? { file, mtimeMs } : latest
      },
      { file: '', mtimeMs: 0 },
    )
    expect(
      bundleMtime,
      `Built client.browser.js is older than ${toPosix(relative(pkgRoot, newestCss.file))}; rebuild @apsis-ai/ui-shell before running guard tests`,
    ).toBeGreaterThanOrEqual(newestCss.mtimeMs)

    const bundleContent = readFileSync(bundlePath, 'utf8')
    const registered = extractRegisteredStylesFromBundle(bundleContent)
    expect(registered.length).toBeGreaterThan(0)

    const byId = new Map(registered.map(entry => [entry.id, entry.css]))
    const bundleViolations: BackdropFilterViolation[] = []
    for (const style of registered) {
      if (!style.css.includes('backdrop-filter')) continue
      bundleViolations.push(...findBackdropFilterOrderViolations(style.css, `bundle:${style.id}`))
    }
    expect(
      bundleViolations,
      bundleViolations.map(v => `${v.file}:${v.line} — ${v.reason}`).join('\n'),
    ).toEqual([])

    for (const styleId of CRITICAL_GLASS_STYLESHEET_IDS) {
      const compiledCss = byId.get(styleId)
      expect(compiledCss, `Expected registered stylesheet ${styleId} in client.browser.js`).toBeDefined()
      const audit = auditBackdropFilterWithAst(compiledCss!, `bundle:${styleId}`)
      expect(audit.violations, `Violations in ${styleId}`).toEqual([])
      expect(
        audit.activeStandardRuleCount,
        `Expected positive standard backdrop-filter retention in ${styleId}`,
      ).toBeGreaterThan(0)
    }
  })
})

describe('UX-5 overlay crystal tokens, shell bridges, left-rail indicator & Lounge long-code fold', () => {
  it('melts --apsis-lounge-overlay-fill into translucent crystal glass and unifies MemoryConfirmModal', () => {
    const tokensCss = readFileSync(resolve(pkgRoot, 'src', 'styles', 'tokens.css'), 'utf8')
    const overlayFillMatch = tokensCss.match(/--apsis-lounge-overlay-fill:\s*([^;]+);/u)
    const overlayFilterMatch = tokensCss.match(/--apsis-lounge-overlay-filter:\s*([^;]+);/u)
    expect(overlayFillMatch?.[1]).toContain('transparent')
    expect(overlayFillMatch?.[1]).toMatch(/7[6-9]%|8[0-2]%/u)
    expect(overlayFilterMatch?.[1]).toBe('blur(20px) saturate(1.35)')

    // Dead 0-ref tokens cleaned up
    expect(tokensCss).not.toContain('--apsis-lounge-mention-pill-ring:')
    expect(tokensCss).not.toContain('--apsis-lounge-mention-all-ring:')
    expect(tokensCss).not.toContain('--apsis-lounge-exp-ring:')

    const memorySharedCss = readFileSync(
      resolve(pkgRoot, 'src', 'client', 'memory-page', 'components', 'MemoryPageShared.module.css'),
      'utf8',
    )
    expect(memorySharedCss).toContain('background: var(--apsis-lounge-overlay-fill);')
    expect(memorySharedCss).toContain('-webkit-backdrop-filter: var(--apsis-lounge-overlay-filter);')
    expect(memorySharedCss).toContain('backdrop-filter: var(--apsis-lounge-overlay-filter);')

    const memorySharedTsx = readFileSync(
      resolve(pkgRoot, 'src', 'client', 'memory-page', 'components', 'MemoryPageShared.tsx'),
      'utf8',
    )
    expect(memorySharedTsx).toContain("import { createPortal } from 'react-dom'")
    expect(memorySharedTsx).toContain('createPortal(modalNode, document.body)')
    expect(memorySharedTsx).toContain('data-apsis-theme={resolvedTheme}')
    expect(memorySharedTsx).toContain('data-apsis-modal-portal="true"')
  })

  it('default-folds >=48-line code blocks in both single-chat and Lounge streams while keeping previews expanded', () => {
    const makeBlock = (matchedSelectors: readonly string[]) =>
      ({
        closest(selector: string) {
          const parts = selector.split(',').map(s => s.trim())
          return parts.some(p => matchedSelectors.includes(p)) ? ({} as Element) : null
        },
      }) as unknown as Element

    const singleChat = makeBlock(['[data-chat-flow]'])
    const loungeInsidePageShell = makeBlock([
      '[data-apsis-page-shell-body]',
      '[data-apsis-lounge-stream]',
      '[data-apsis-lounge-message]',
    ])
    const docPreviewInsideLounge = makeBlock([
      '[data-apsis-lounge-stream]',
      '[data-document-markdown]',
    ])
    const settingsPageShell = makeBlock(['[data-apsis-page-shell-body]'])

    expect(isSingleChatCodeBlock(singleChat)).toBe(true)
    expect(isSingleChatCodeBlock(loungeInsidePageShell)).toBe(false)

    expect(isLoungeChatCodeBlock(loungeInsidePageShell)).toBe(true)
    expect(isLoungeChatCodeBlock(docPreviewInsideLounge)).toBe(false)
    expect(isLoungeChatCodeBlock(settingsPageShell)).toBe(false)

    expect(isChatStreamCodeBlock(singleChat)).toBe(true)
    expect(isChatStreamCodeBlock(loungeInsidePageShell)).toBe(true)
    expect(isChatStreamCodeBlock(docPreviewInsideLounge)).toBe(false)
    expect(isChatStreamCodeBlock(settingsPageShell)).toBe(false)
  })

  it('publishes and resets shared Lounge archive bridge cleanly with s_ prefix normalization and owner-token isolation (A-P2-05)', async () => {
    resetLoungeArchiveBridge()
    expect(getLoungeArchiveBridgeSnapshot().archivedSessionIds.size).toBe(0)
    expect(isLoungeRoomArchived('room-1')).toBe(false)

    let notifications = 0
    const unsub = loungeArchiveBridgeStore.subscribe(() => {
      notifications += 1
    })
    const archived: string[] = []
    const unarchived: string[] = []

    const ownerA = Symbol('owner-a')
    const ownerB = Symbol('owner-b')

    publishLoungeArchiveBridge(
      {
        archivedSessionIds: new Set(['s_room-1']),
        archiveRoom: async sid => {
          archived.push(sid)
        },
        unarchiveRoom: async sid => {
          unarchived.push(sid)
        },
      },
      ownerA,
    )

    expect(notifications).toBe(1)
    expect(isLoungeRoomArchived('room-1')).toBe(true)
    expect(isLoungeRoomArchived('s_room-1')).toBe(true)
    expect(isLoungeRoomArchived('room-2')).toBe(false)
    expect(isLoungeRoomArchived('s_room-3', new Set(['room-3']))).toBe(true)

    await getLoungeArchiveBridgeSnapshot().archiveRoom?.('room-2')
    await getLoungeArchiveBridgeSnapshot().unarchiveRoom?.('room-1')
    expect(archived).toEqual(['room-2'])
    expect(unarchived).toEqual(['room-1'])

    // New mounted instance publishes under ownerB before stale ownerA runs cleanup -> ownerA reset is a no-op
    const nextArchivedSet = new Set(['s_room-9', 'room-9'])
    publishLoungeArchiveBridge(
      {
        archivedSessionIds: nextArchivedSet,
        archiveRoom: async () => {},
        unarchiveRoom: async () => {},
      },
      ownerB,
    )
    expect(notifications).toBe(2)

    resetLoungeArchiveBridge(ownerA)
    expect(getLoungeArchiveBridgeSnapshot().archivedSessionIds).toBe(nextArchivedSet)
    expect(isLoungeRoomArchived('room-9')).toBe(true)
    expect(notifications).toBe(2)

    // Matching ownerB cleanup resets cleanly with zero residue
    resetLoungeArchiveBridge(ownerB)
    unsub()
    expect(getLoungeArchiveBridgeSnapshot().archivedSessionIds.size).toBe(0)
    expect(getLoungeArchiveBridgeSnapshot().archiveRoom).toBeUndefined()
  })

  it('maps archive/unarchive session IDs back to canonical host s_ keys (A-P2-04)', () => {
    const sessionsById = {
      s_room_1: { id: 's_room_1' },
      plain_room: { id: 'plain_room' },
    }
    const archivedList = ['s_room_1', 's_room_2', 'room_2', 'bare_room']

    // Archive prefers live host sessionsById key (`s_room_1` when Lounge passes bare `room_1`)
    expect(resolveHostSessionIdForArchive('room_1', sessionsById, archivedList)).toBe('s_room_1')
    expect(resolveHostSessionIdForArchive('s_room_1', sessionsById, archivedList)).toBe('s_room_1')
    expect(resolveHostSessionIdForArchive('s_plain_room', sessionsById, archivedList)).toBe('plain_room')
    expect(resolveHostSessionIdForArchive('new_room', sessionsById, archivedList)).toBe('new_room')
    expect(resolveHostSessionIdForArchive('   ', sessionsById, archivedList)).toBe('')

    // Unarchive resolves every raw stored host entry matching the normalized room ID
    expect(resolveHostArchivedSessionIdsForUnarchive('room_1', archivedList, sessionsById)).toEqual([
      's_room_1',
    ])
    expect(resolveHostArchivedSessionIdsForUnarchive('room_2', archivedList, sessionsById)).toEqual([
      's_room_2',
      'room_2',
    ])
    expect(resolveHostArchivedSessionIdsForUnarchive('s_bare_room', archivedList, sessionsById)).toEqual([
      'bare_room',
    ])
    expect(resolveHostArchivedSessionIdsForUnarchive('unlisted_room', archivedList, sessionsById)).toEqual([
      'unlisted_room',
    ])
    expect(resolveHostArchivedSessionIdsForUnarchive('', archivedList, sessionsById)).toEqual([])
  })

  it('end-to-end useSpatialShellBridge: maps s_ archive/unarchive IDs, rejects when host service is absent, and survives same-commit remount (A-P2-04 & A-P2-05)', async () => {
    resetLoungeArchiveBridge()

    class MiniNode {
      readonly nodeType: number
      readonly tagName: string
      readonly nodeName: string
      readonly childNodes: MiniNode[] = []
      parentNode: MiniNode | null = null
      ownerDocument: MiniDoc | null = null
      constructor(nodeType: number, tag = '') {
        this.nodeType = nodeType
        this.tagName = tag.toUpperCase()
        this.nodeName = this.tagName
      }
      appendChild(child: MiniNode): MiniNode {
        child.parentNode = this
        this.childNodes.push(child)
        return child
      }
      removeChild(child: MiniNode): MiniNode {
        const idx = this.childNodes.indexOf(child)
        if (idx >= 0) this.childNodes.splice(idx, 1)
        child.parentNode = null
        return child
      }
      addEventListener(): void {}
      removeEventListener(): void {}
      getAttribute(): string | null {
        return null
      }
      querySelector(): MiniNode | null {
        return null
      }
      querySelectorAll(): MiniNode[] {
        return []
      }
    }

    class MiniDoc extends MiniNode {
      readonly body: MiniNode
      readonly documentElement: MiniNode
      constructor() {
        super(9, '#document')
        this.documentElement = new MiniNode(1, 'html')
        this.documentElement.ownerDocument = this
        this.body = new MiniNode(1, 'body')
        this.body.ownerDocument = this
        this.appendChild(this.documentElement)
        this.documentElement.appendChild(this.body)
      }
      createElement(tag: string): MiniNode {
        const el = new MiniNode(1, tag)
        el.ownerDocument = this
        return el
      }
      createTextNode(): MiniNode {
        const el = new MiniNode(3, '#text')
        el.ownerDocument = this
        return el
      }
    }

    const prevG = {
      document: (globalThis as Record<string, unknown>).document,
      window: (globalThis as Record<string, unknown>).window,
      Node: (globalThis as Record<string, unknown>).Node,
      Element: (globalThis as Record<string, unknown>).Element,
      HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
      HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    }
    const doc = new MiniDoc()
    const container = doc.createElement('div')
    doc.body.appendChild(container)
    class FakeIFrame extends MiniNode {}
    Object.assign(globalThis, {
      document: doc,
      window: {
        HTMLIFrameElement: FakeIFrame,
        addEventListener() {},
        removeEventListener() {},
      },
      Node: MiniNode,
      Element: MiniNode,
      HTMLElement: MiniNode,
      HTMLIFrameElement: FakeIFrame,
      IS_REACT_ACT_ENVIRONMENT: true,
    })

    const makeStaticStore = <T,>(value: T): HostObservable<T> => ({
      getSnapshot: () => value,
      subscribe: () => () => {},
    })

    const archiveSpy = vi.fn(async (_id: string) => {})
    const unarchiveSpy = vi.fn(async (_id: string) => {})

    const ctxV1: SpatialShellContextLike = {
      get(name: string) {
        if (name === 'sessions') {
          return {
            list: makeStaticStore({
              phase: 'ready',
              byId: { s_room_1: { id: 's_room_1', title: 'Room 1', running: false } },
            }),
          }
        }
        if (name === 'workspaces') {
          return {
            list: makeStaticStore({
              phase: 'ready',
              items: [],
              archivedSessionIds: ['s_room_1'],
            }),
          }
        }
        if (name === 'uiWorkspace') {
          return {
            archiveSession: archiveSpy,
            unarchiveSession: unarchiveSpy,
          }
        }
        return undefined
      },
    }

    const ctxV2NoService: SpatialShellContextLike = {
      get(name: string) {
        if (name === 'workspaces') {
          return {
            list: makeStaticStore({
              phase: 'ready',
              items: [],
              archivedSessionIds: ['s_room_2'],
            }),
          }
        }
        return undefined
      },
    }

    const layoutStore = createApsisLayoutStore({
      initialWidth: 1600,
      initialPosture: 'page',
      spatialRailEnabled: true,
    })
    const tEn = createShellTranslator('en')

    function BridgeHarness({ ctx }: { readonly ctx: SpatialShellContextLike }) {
      const shellRef = useRef<HTMLDivElement | null>(null)
      const snap = layoutStore.getState()
      useSpatialShellBridge({
        ctx,
        layoutStore,
        layout: { selectPanel: vi.fn() },
        activePanelId: 'apsis-lounge',
        posture: snap.posture,
        drawerPinned: snap.drawerPinned,
        floatingDrawerOpen: snap.floatingDrawerOpen,
        shellRef,
        hasSlotError: false,
        t: tEn,
      })
      return null
    }

    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(createElement(BridgeHarness, { key: 'v1', ctx: ctxV1 }))
      })

      expect(isLoungeRoomArchived('room_1')).toBe(true)
      expect(isLoungeRoomArchived('s_room_1')).toBe(true)

      // Bare room_1 maps back to canonical host s_room_1 on both archive & unarchive
      await getLoungeArchiveBridgeSnapshot().archiveRoom!('room_1')
      await getLoungeArchiveBridgeSnapshot().unarchiveRoom!('room_1')
      expect(archiveSpy).toHaveBeenCalledWith('s_room_1')
      expect(unarchiveSpy).toHaveBeenCalledWith('s_room_1')

      // Replace instance in the same React commit -> old v1 cleanup must NOT clear v2's bridge
      await act(async () => {
        root.render(createElement(BridgeHarness, { key: 'v2', ctx: ctxV2NoService }))
      })

      expect(isLoungeRoomArchived('room_2')).toBe(true)
      expect(isLoungeRoomArchived('s_room_2')).toBe(true)
      expect(isLoungeRoomArchived('room_1')).toBe(false)

      // Missing archive/unarchive host service MUST explicitly reject (never silently resolve)
      await expect(getLoungeArchiveBridgeSnapshot().archiveRoom!('room_2')).rejects.toThrow(
        /Archive session service unavailable/i,
      )
      await expect(getLoungeArchiveBridgeSnapshot().unarchiveRoom!('room_2')).rejects.toThrow(
        /Unarchive session service unavailable/i,
      )

      // Final unmount resets cleanly with zero residue
      await act(async () => {
        root.unmount()
      })
      expect(getLoungeArchiveBridgeSnapshot().archivedSessionIds.size).toBe(0)
      expect(getLoungeArchiveBridgeSnapshot().archiveRoom).toBeUndefined()
      expect(getLoungeArchiveBridgeSnapshot().unarchiveRoom).toBeUndefined()
    } finally {
      resetLoungeArchiveBridge()
      for (const [k, v] of Object.entries(prevG)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k]
        else (globalThis as Record<string, unknown>)[k] = v
      }
    }
  })

  it('renders restrained Lounge running micro-dot on ApsisLeftRail strictly when loungeRunning is true', () => {
    const idleHtml = renderToStaticMarkup(
      createElement(ApsisLeftRail, {
        activeId: 'home',
        characters: [],
        showLounge: true,
        loungeRunning: false,
      }),
    )
    expect(idleHtml).toContain('data-apsis-rail-id="lounge"')
    expect(idleHtml).toContain('data-lounge-running="false"')
    expect(idleHtml).not.toContain('data-apsis-lounge-running-dot="true"')

    const runningHtml = renderToStaticMarkup(
      createElement(ApsisLeftRail, {
        activeId: 'home',
        characters: [],
        showLounge: true,
        loungeRunning: true,
      }),
    )
    expect(runningHtml).toContain('data-lounge-running="true"')
    expect(runningHtml).toContain('data-apsis-lounge-running-dot="true"')
  })
})
