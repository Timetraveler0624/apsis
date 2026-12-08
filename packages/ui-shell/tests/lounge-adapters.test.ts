import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  type ApsisAgentProfileClientLike,
  type ApsisAgentProfileSnapshotLike,
  type ApsisGroupChatClientLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisGroupRoomStreamEventLike,
  type ApsisGroupSessionViewLike,
  type ApsisMemoryClientLike,
  type ApsisMemorySnapshotLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import {
  APSIS_SHELL_EN,
  APSIS_SHELL_ZH,
  createShellTranslator,
  type ApsisShellLocaleKey,
} from '../src/client/i18n.js'
import {
  createLiveLoungeAdapter,
  createMockLoungeAdapter,
  detectAllowedImageMagicMime,
  LOUNGE_MOCK_FIXED_NOW_MS,
  prepareLoungeAttachments,
  uint8ArrayToBase64,
} from '../src/client/lounge/adapters.js'
import {
  LoungeMarkdown,
  parseMarkdownBlocks,
  sanitizeMarkdownUrl,
  tokenizeMentions,
  type LoungeMentionTarget,
} from '../src/client/lounge/markdown.js'
import {
  isGroupBusyError,
  isGroupNotFoundError,
  isRoomRelayActive,
  LOUNGE_MAX_ATTACHMENTS,
  LOUNGE_MAX_FILE_BYTES,
  LOUNGE_MAX_IMAGE_BYTES,
  resolveLoungeDeepLink,
  type LiveLoungeContextLike,
  type LoungeAttachmentFileLike,
  type LoungeMockScenario,
} from '../src/client/lounge/types.js'
import {
  buildCharacterNavItems,
  filterSessions,
  findLatestSessionForAgent,
  isSharedGroupSessionId,
  resolveCharacterPresence,
  type NavigationSessionItem,
} from '../src/client/navigation/session-model.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const tokensCssPath = resolve(__dirname, '..', 'src', 'styles', 'tokens.css')
const composerCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeComposer.module.css',
)
const drawerCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeRoomDrawer.module.css',
)
const sharedCssPath = resolve(
  __dirname,
  '..',
  'src',
  'client',
  'lounge',
  'components',
  'LoungeShared.module.css',
)

function createTestObservable<T>(initial: T): HostObservable<T> & {
  set(next: T): void
  listenerCount(): number
} {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    listenerCount: () => listeners.size,
  }
}

function makeFakeFile(
  name: string,
  type: string,
  bytes: Uint8Array,
  overrideSize?: number,
): LoungeAttachmentFileLike {
  return {
    name,
    type,
    size: overrideSize ?? bytes.byteLength,
    async arrayBuffer() {
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    },
  }
}

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const VALID_WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])

function makeGroupView(
  overrides: Partial<ApsisGroupSessionViewLike> = {},
): ApsisGroupSessionViewLike {
  return {
    sessionId: 'grp_live_1',
    groupId: 'grp_live_1',
    title: 'Design Council',
    topic: 'Review architecture boundaries',
    state: 'loaded',
    memberAgentIds: ['architect', 'researcher'],
    members: [
      { agentId: 'architect', displayName: 'Architect', bio: 'Systems', accentColor: '#88C0D0' },
      { agentId: 'researcher', displayName: 'Researcher', bio: 'Benchmarks', accentColor: '#97B38B' },
    ],
    maxRelayHops: 3,
    routingMode: 'mention_and_judge',
    memoryMode: 'readonly',
    memoryModeLocked: false,
    hideHumanIdentity: false,
    relay: {
      phase: 'idle',
      thinkingAgentId: null,
      activeSpeakerName: null,
      activeAttemptId: null,
      queuedAgentIds: [],
      remainingRelayHops: 3,
      interruptedByUser: false,
      activeTurn: 0,
      currentRelayHop: 0,
      lastSpeakerAgentId: null,
    },
    speakerAttributionCount: 0,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:05:00.000Z',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// 1. Batch 6 tokens.css & bilingual neutral i18n parity
// ---------------------------------------------------------------------------

describe('Batch 6 tokens.css & neutral lounge.* i18n contracts', () => {
  it('defines Batch 6 Lounge semantic tokens in tokens.css', () => {
    const css = readFileSync(tokensCssPath, 'utf8')
    const expectedTokens = [
      '--apsis-lounge-header-h:',
      '--apsis-lounge-status-bar-h:',
      '--apsis-lounge-drawer-w:',
      '--apsis-lounge-accent-bar-w:       2px;',
      '--apsis-lounge-composer-max-h:',
      '--apsis-lounge-mention-max-h:',
      '--apsis-lounge-mention-w:',
      '--apsis-lounge-attach-thumb:',
      '--apsis-lounge-compaction-line:',
      '--apsis-lounge-tooltip-max-w:',
      '--apsis-lounge-tooltip-bg:',
      '--apsis-lounge-overlay-fill:',
      '--apsis-lounge-overlay-filter:',
    ]
    for (const token of expectedTokens) {
      expect(css, `missing token ${token}`).toContain(token)
    }
    // V1: verify anti-bleed-through overlay fill & filter applied across popover, drawer, and tooltip
    for (const filePath of [composerCssPath, drawerCssPath, sharedCssPath]) {
      const sheet = readFileSync(filePath, 'utf8')
      expect(sheet, `${filePath} missing --apsis-lounge-overlay-fill`).toContain(
        'var(--apsis-lounge-overlay-fill)',
      )
      expect(sheet, `${filePath} missing --apsis-lounge-overlay-filter`).toContain(
        'var(--apsis-lounge-overlay-filter)',
      )
    }
  })

  it('includes matched strictly neutral ZH/EN keys for lounge.*', () => {
    const zhKeys = (Object.keys(APSIS_SHELL_ZH) as ApsisShellLocaleKey[]).filter(k =>
      k.startsWith('lounge.'),
    )
    const enKeys = (Object.keys(APSIS_SHELL_EN) as ApsisShellLocaleKey[]).filter(k =>
      k.startsWith('lounge.'),
    )
    expect(zhKeys.length).toBeGreaterThan(100)
    expect(zhKeys).toEqual(enKeys)

    const forbiddenPersonaTerms = /洛洛|Liora|澄澄|Clair|团子|恋人|陪伴/i
    for (const key of zhKeys) {
      expect(APSIS_SHELL_ZH[key].trim().length, `empty ZH ${key}`).toBeGreaterThan(0)
      expect(APSIS_SHELL_EN[key].trim().length, `empty EN ${key}`).toBeGreaterThan(0)
      expect(APSIS_SHELL_ZH[key]).not.toMatch(forbiddenPersonaTerms)
      expect(APSIS_SHELL_EN[key]).not.toMatch(forbiddenPersonaTerms)
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Markdown parser, URL sanitizer, mention highlighter & zero-XSS renderer
// ---------------------------------------------------------------------------

describe('Lounge markdown parser, URL sanitization & @mention highlighting', () => {
  const mentions: readonly LoungeMentionTarget[] = [
    { agentId: 'architect', displayName: 'Architect', accentColor: '#88C0D0' },
    { agentId: 'senior-arch', displayName: 'Senior Architect', accentColor: '#D2C5AC' },
    { agentId: 'critic', displayName: 'Critic', accentColor: '#97B38B' },
  ]

  it('sanitizeMarkdownUrl admits http(s) and rejects javascript:/data:/vbscript:/file:/control chars', () => {
    expect(sanitizeMarkdownUrl('https://example.com/docs?q=1#top')).toBe(
      'https://example.com/docs?q=1#top',
    )
    expect(sanitizeMarkdownUrl('  http://127.0.0.1:8080/health  ')).toBe(
      'http://127.0.0.1:8080/health',
    )
    expect(sanitizeMarkdownUrl('javascript:alert(1)')).toBeNull()
    expect(sanitizeMarkdownUrl('JAVASCRIPT:alert(document.cookie)')).toBeNull()
    expect(sanitizeMarkdownUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(sanitizeMarkdownUrl('vbscript:msgbox(1)')).toBeNull()
    expect(sanitizeMarkdownUrl('file:///etc/passwd')).toBeNull()
    expect(sanitizeMarkdownUrl('https://example.com/\x00evil')).toBeNull()
    expect(sanitizeMarkdownUrl('https://example.com/\nevil')).toBeNull()
    expect(sanitizeMarkdownUrl('/relative/path')).toBeNull()
    expect(sanitizeMarkdownUrl('')).toBeNull()
  })

  it('parseMarkdownBlocks handles headings, lists, blockquotes, hr, fenced & unclosed code blocks', () => {
    const sample = [
      '## Architecture Notes',
      '',
      '> Quoted insight',
      '> - nested bullet',
      '',
      '1. First step',
      '2. Second step',
      '',
      '---',
      '',
      '```ts',
      'const x = 1',
      '```',
      '',
      '~~~bash',
      'echo "streaming unclosed fence"',
    ].join('\n')

    const blocks = parseMarkdownBlocks(sample)
    expect(blocks.map(b => b.type)).toEqual([
      'heading',
      'blockquote',
      'list',
      'hr',
      'code',
      'code',
    ])
    expect(blocks[0]).toEqual({ type: 'heading', level: 2, text: 'Architecture Notes' })
    expect(blocks[1]?.type === 'blockquote' && blocks[1].blocks.length).toBe(2)
    expect(blocks[2]).toEqual({
      type: 'list',
      ordered: true,
      start: 1,
      items: ['First step', 'Second step'],
    })
    expect(blocks[4]).toEqual({ type: 'code', language: 'ts', code: 'const x = 1' })
    expect(blocks[5]).toEqual({
      type: 'code',
      language: 'bash',
      code: 'echo "streaming unclosed fence"',
    })
  })

  it('tokenizeMentions highlights member mentions, @all/@全体, longest-first, and skips emails/partial slugs', () => {
    const segs = tokenizeMentions(
      'Ping @Senior Architect, @Architect, @all, @全体, @全体成员, skip user@architect.dev and @architects.',
      mentions,
    )
    const mentionSegs = segs.filter(s => s.type === 'mention')
    expect(mentionSegs).toEqual([
      {
        type: 'mention',
        raw: '@Senior Architect',
        kind: 'member',
        target: 'senior-arch',
        accentColor: '#D2C5AC',
      },
      {
        type: 'mention',
        raw: '@Architect',
        kind: 'member',
        target: 'architect',
        accentColor: '#88C0D0',
      },
      { type: 'mention', raw: '@all', kind: 'all', target: 'all' },
      { type: 'mention', raw: '@全体', kind: 'all', target: 'all' },
      { type: 'mention', raw: '@全体成员', kind: 'all', target: 'all' },
    ])
  })

  it('LoungeMarkdown blocks javascript: & raw HTML XSS, emits .md-code-block + [data-code-block-content], and highlights mentions', () => {
    const tEn = createShellTranslator('en')
    const markdown = [
      'Click [evil](javascript:alert(1)) or [safe](https://example.com/guide).',
      '',
      '<script>alert("xss")</script><img src=x onerror=alert(1)>',
      '',
      'Ask @Architect and @全体 to check:',
      '',
      '```ts',
      'export const ok = true',
      '```',
    ].join('\n')

    const html = renderToStaticMarkup(
      createElement(LoungeMarkdown, {
        text: markdown,
        mentions,
        streaming: true,
        t: tEn,
      }),
    )

    // Zero javascript: href and zero injected raw HTML elements
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img ')
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
    // Safe link preserved with hardened attributes
    expect(html).toContain('href="https://example.com/guide"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('target="_blank"')
    // Long-code-fold compatible code block contract
    expect(html).toContain('class="md-code-block"')
    expect(html).toContain('data-streaming="true"')
    expect(html).toContain('data-code-block-content="true"')
    expect(html).toContain('data-code-block-banner="true"')
    // Mention tokens highlighted
    expect(html).toContain('data-apsis-lounge-mention="architect"')
    expect(html).toContain('data-mention-kind="member"')
    expect(html).toContain('data-apsis-lounge-mention="all"')
    expect(html).toContain('data-mention-kind="all"')
  })

  it('parseMarkdownBlocks & LoungeMarkdown render GFM tables with alignment, inline code pipes, meta, and custom codeBlock hook', () => {
    const tZh = createShellTranslator('zh')
    const sample = [
      '1. 会话注入的运行时元信息',
      '| 项 | 值 | 状态 |',
      '|:---|---:|:---:|',
      '| 工作目录 | `C:\\Users\\PC\\a|b` | **就绪** |',
      '| 链接 | [示例](https://example.com) \\| [禁](javascript:alert(1)) | OK |',
      '',
      '```svg title="Star Badge"',
      '<svg viewBox="0 0 10 10"></svg>',
      '```',
    ].join('\n')

    const blocks = parseMarkdownBlocks(sample)
    expect(blocks.map(b => b.type)).toEqual(['list', 'table', 'code'])
    const tableBlock = blocks[1]!
    expect(tableBlock.type).toBe('table')
    if (tableBlock.type === 'table') {
      expect(tableBlock.headers).toEqual(['项', '值', '状态'])
      expect(tableBlock.alignments).toEqual(['left', 'right', 'center'])
      expect(tableBlock.rows).toEqual([
        ['工作目录', '`C:\\Users\\PC\\a|b`', '**就绪**'],
        ['链接', '[示例](https://example.com) | [禁](javascript:alert(1))', 'OK'],
      ])
    }
    const codeBlock = blocks[2]!
    expect(codeBlock).toEqual({
      type: 'code',
      language: 'svg',
      meta: 'title="Star Badge"',
      code: '<svg viewBox="0 0 10 10"></svg>',
    })

    const html = renderToStaticMarkup(
      createElement(LoungeMarkdown, {
        text: sample,
        t: tZh,
        renderCodeBlock: ctx =>
          ctx.language === 'svg'
            ? createElement('div', {
                'data-custom-svg-card': ctx.meta ?? '',
              })
            : undefined,
      }),
    )
    expect(html).toContain('data-apsis-lounge-table="true"')
    expect(html).toContain('<table')
    expect(html).toContain('<thead>')
    expect(html).toContain('<tbody>')
    expect(html).toContain('text-align:right')
    expect(html).toContain('text-align:center')
    expect(html).toContain('C:\\Users\\PC\\a|b')
    expect(html).toContain('https://example.com')
    expect(html).not.toContain('javascript:')
    expect(html).toContain('data-custom-svg-card="title=&quot;Star Badge&quot;"')
  })
})

// ---------------------------------------------------------------------------
// 3. prepareLoungeAttachments (magic bytes, XSS/SVG/NUL/oversize/max-4)
// ---------------------------------------------------------------------------

describe('prepareLoungeAttachments & image magic-byte validation', () => {
  it('sniffs PNG, JPEG, and WebP magic bytes and rejects non-raster bytes', () => {
    expect(detectAllowedImageMagicMime(VALID_PNG_BYTES)).toBe('image/png')
    expect(detectAllowedImageMagicMime(VALID_JPEG_BYTES)).toBe('image/jpeg')
    expect(detectAllowedImageMagicMime(VALID_WEBP_BYTES)).toBe('image/webp')
    expect(
      detectAllowedImageMagicMime(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    ).toBeNull()
    expect(detectAllowedImageMagicMime(new TextEncoder().encode('<html><body>hi</body></html>'))).toBeNull()
    expect(detectAllowedImageMagicMime(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBeNull()
  })

  it('accepts valid PNG/JPEG/WebP and UTF-8 text files while rejecting SVG, HTML-as-PNG, oversize, NUL-byte, and >4 files', async () => {
    const utf8Text = new TextEncoder().encode('# Contract Notes\nLine two')
    const res = await prepareLoungeAttachments([
      makeFakeFile('shot.png', 'image/png', VALID_PNG_BYTES),
      makeFakeFile('photo.jpg', 'image/jpeg', VALID_JPEG_BYTES),
      makeFakeFile('banner.webp', 'image/webp', VALID_WEBP_BYTES),
      makeFakeFile('notes.md', 'text/markdown', utf8Text),
    ])

    expect(res.errors).toEqual([])
    expect(res.accepted).toHaveLength(4)
    expect(res.accepted[0]).toMatchObject({
      kind: 'image',
      name: 'shot.png',
      mimeType: 'image/png',
      dataBase64: uint8ArrayToBase64(VALID_PNG_BYTES),
    })
    expect(res.accepted[0]?.previewUrl).toMatch(/^data:image\/png;base64,/)
    expect(res.accepted[1]?.mimeType).toBe('image/jpeg')
    expect(res.accepted[2]?.mimeType).toBe('image/webp')
    expect(res.accepted[3]).toMatchObject({
      kind: 'file',
      name: 'notes.md',
      mimeType: 'text/markdown',
      textPreview: '# Contract Notes\nLine two',
    })

    // Reject SVG, HTML disguised as PNG, oversize image, oversize file, NUL-byte binary, empty file
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    const htmlBytes = new TextEncoder().encode('<!doctype html><script>alert(1)</script>')
    const nulBytes = new Uint8Array([0x61, 0x62, 0x00, 0x63])
    const rejected = await prepareLoungeAttachments([
      makeFakeFile('vector.svg', 'image/svg+xml', svgBytes),
      makeFakeFile('spoofed.png', 'image/png', htmlBytes),
      makeFakeFile('huge.png', 'image/png', VALID_PNG_BYTES, LOUNGE_MAX_IMAGE_BYTES + 1),
      makeFakeFile('huge.txt', 'text/plain', utf8Text, LOUNGE_MAX_FILE_BYTES + 1),
    ])
    expect(rejected.accepted).toHaveLength(0)
    expect(rejected.errors.map(e => e.code)).toEqual([
      'unsupported_image_type',
      'unsupported_image_type',
      'image_too_large',
      'file_too_large',
    ])

    const rejectedMore = await prepareLoungeAttachments([
      makeFakeFile('binary.dat', 'application/octet-stream', nulBytes),
      makeFakeFile('empty.txt', 'text/plain', new Uint8Array(0)),
    ])
    expect(rejectedMore.accepted).toHaveLength(0)
    expect(rejectedMore.errors.map(e => e.code)).toEqual(['binary_file_rejected', 'empty_file'])

    // Enforce max 4 attachments considering existingCount
    const overflow = await prepareLoungeAttachments(
      [
        makeFakeFile('a.txt', 'text/plain', utf8Text),
        makeFakeFile('b.txt', 'text/plain', utf8Text),
      ],
      LOUNGE_MAX_ATTACHMENTS - 1,
    )
    expect(overflow.accepted).toHaveLength(1)
    expect(overflow.errors).toEqual([{ fileName: 'b.txt', code: 'max_count_exceeded' }])
  })
})

// ---------------------------------------------------------------------------
// 4. Pure helpers in lounge/types.ts
// ---------------------------------------------------------------------------

describe('lounge/types pure helpers', () => {
  it('detects APSIS_GROUP_BUSY / APSIS_GROUP_NOT_FOUND safely including nested causes and cycles', () => {
    expect(isGroupBusyError({ code: 'APSIS_GROUP_BUSY' })).toBe(true)
    expect(isGroupBusyError({ cause: new Error('409 APSIS_GROUP_BUSY') })).toBe(true)
    expect(isGroupBusyError(new Error('network timeout'))).toBe(false)

    expect(isGroupNotFoundError({ code: 'APSIS_GROUP_NOT_FOUND' })).toBe(true)
    expect(isGroupNotFoundError('APSIS_GROUP_NOT_FOUND')).toBe(true)
    const cyclic: Record<string, unknown> = { message: 'other' }
    cyclic.cause = cyclic
    expect(isGroupNotFoundError(cyclic)).toBe(false)
  })

  it('evaluates isRoomRelayActive and resolves Lounge deep links with s_ normalization', () => {
    expect(isRoomRelayActive(null)).toBe(false)
    expect(
      isRoomRelayActive({
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
      }),
    ).toBe(false)
    expect(
      isRoomRelayActive({
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: ['critic'],
        remainingRelayHops: 2,
        interruptedByUser: false,
        activeTurn: 1,
        currentRelayHop: 1,
        lastSpeakerAgentId: 'architect',
      }),
    ).toBe(true)

    const adapter = createMockLoungeAdapter({ scenario: 'active-chat', initialLocale: 'en' })
    const rooms = adapter.state.getSnapshot().rooms
    expect(resolveLoungeDeepLink({ mode: 'create' }, rooms)).toEqual({
      mode: 'create',
      sessionId: null,
      openDrawer: false,
    })
    expect(
      resolveLoungeDeepLink({ sessionId: 's_room-doc-polish', openDrawer: true }, rooms),
    ).toEqual({
      mode: 'room',
      sessionId: 'room-doc-polish',
      openDrawer: true,
    })
    expect(resolveLoungeDeepLink({ sessionId: 'missing' }, rooms)).toEqual({
      mode: 'room',
      sessionId: 'room-arch-review',
      openDrawer: false,
    })
    adapter.dispose()
  })
})

// ---------------------------------------------------------------------------
// 5. createMockLoungeAdapter flows
// ---------------------------------------------------------------------------

describe('createMockLoungeAdapter deterministic scenarios & full flows', () => {
  it('supports every mock scenario with neutral characters and deterministic timestamps', () => {
    const scenarios: readonly LoungeMockScenario[] = [
      'active-chat',
      'relay-streaming',
      'mention-picker',
      'room-drawer',
      'create-room',
      'empty',
      'unavailable',
    ]
    const forbidden = /洛洛|Liora|澄澄|Clair|团子/i
    for (const sc of scenarios) {
      const adapter = createMockLoungeAdapter({
        scenario: sc,
        initialLocale: 'en',
        nowMs: LOUNGE_MOCK_FIXED_NOW_MS,
      })
      const snap = adapter.state.getSnapshot()
      expect(JSON.stringify(snap)).not.toMatch(forbidden)
      if (sc === 'unavailable') {
        expect(snap.available).toBe(false)
        expect(snap.rooms).toHaveLength(0)
      } else if (sc === 'empty') {
        expect(snap.available).toBe(true)
        expect(snap.rooms).toHaveLength(0)
      } else {
        expect(snap.available).toBe(true)
        expect(snap.rooms.length).toBeGreaterThanOrEqual(3)
      }
      if (sc === 'relay-streaming') {
        const active = snap.rooms[0]!
        expect(active.relay.phase).toBe('speaking')
        expect(snap.timelines[active.sessionId]?.liveDrafts).toHaveLength(1)
      }
      if (sc === 'mention-picker') {
        const active = snap.rooms[0]!
        expect(active.members.length).toBe(4)
        expect(active.maxRelayHops).toBe(3)
      }
      adapter.dispose()
    }
  })

  it('handles create, open cold room, send, interrupt/stopRelay, compact, update roster + hideHumanIdentity, and delete', async () => {
    const adapter = createMockLoungeAdapter({
      scenario: 'relay-streaming',
      initialLocale: 'en',
      nowMs: LOUNGE_MOCK_FIXED_NOW_MS,
    })

    // 1. Compacting while relay is active rejects with APSIS_GROUP_BUSY
    await expect(adapter.compactRoom('room-arch-review')).rejects.toMatchObject({
      code: 'APSIS_GROUP_BUSY',
    })

    // 2. Stop relay commits partial draft with interrupted: true and resets relay to idle
    await adapter.stopRelay('room-arch-review', true)
    let snap = adapter.state.getSnapshot()
    const room1AfterStop = snap.rooms.find(r => r.sessionId === 'room-arch-review')!
    expect(room1AfterStop.relay.phase).toBe('idle')
    expect(room1AfterStop.relay.interruptedByUser).toBe(true)
    const tlAfterStop = snap.timelines['room-arch-review']!
    expect(tlAfterStop.liveDrafts).toHaveLength(0)
    expect(tlAfterStop.messages.some(m => m.interrupted === true)).toBe(true)

    // 3. Compact succeeds once idle and appends neutral compaction digest
    const msgCountBeforeCompact = tlAfterStop.messages.length
    await adapter.compactRoom('room-arch-review')
    snap = adapter.state.getSnapshot()
    const tlAfterCompact = snap.timelines['room-arch-review']!
    expect(tlAfterCompact.messages.length).toBe(msgCountBeforeCompact + 1)
    expect(tlAfterCompact.messages[tlAfterCompact.messages.length - 1]?.role).toBe('compaction')

    // 4. Open cold indexed room transitions state -> 'loaded'
    const coldBefore = snap.rooms.find(r => r.sessionId === 'room-cold-archive')!
    expect(coldBefore.state).toBe('indexed')
    const opened = await adapter.openRoom('room-cold-archive')
    expect(opened.state).toBe('loaded')
    await expect(adapter.openRoom('does-not-exist')).rejects.toMatchObject({
      code: 'APSIS_GROUP_NOT_FOUND',
    })

    // 5. Create room enforces >= 2 members and stores topic/memoryMode/hideHumanIdentity
    await expect(
      adapter.createRoom({ title: 'Too Small', memberAgentIds: ['architect'] }),
    ).rejects.toMatchObject({ code: 'APSIS_GROUP_BAD_REQUEST' })

    const created = await adapter.createRoom({
      title: 'Protocol Review',
      topic: 'Verify incognito + hidden identity',
      memberAgentIds: ['architect', 'editor'],
      routingMode: 'round_robin',
      maxRelayHops: 4,
      memoryMode: 'incognito',
      hideHumanIdentity: true,
    })
    expect(created.title).toBe('Protocol Review')
    expect(created.topic).toBe('Verify incognito + hidden identity')
    expect(created.memoryMode).toBe('incognito')
    expect(created.hideHumanIdentity).toBe(true)
    expect(adapter.state.getSnapshot().activeRoomId).toBe(created.sessionId)

    // 6. Send message appends user + @mentioned responder and locks memoryModeLocked
    await adapter.sendMessage({
      sessionId: created.sessionId,
      text: '@Editor please review this paragraph.',
    })
    snap = adapter.state.getSnapshot()
    const updatedCreated = snap.rooms.find(r => r.sessionId === created.sessionId)!
    expect(updatedCreated.memoryModeLocked).toBe(true)
    const createdMsgs = snap.timelines[created.sessionId]!.messages
    expect(createdMsgs).toHaveLength(2)
    expect(createdMsgs[0]?.role).toBe('user')
    expect(createdMsgs[1]?.speaker?.agentId).toBe('editor')

    // 7. Update roster enforces >=2 guard and updates hideHumanIdentity & member order
    await expect(
      adapter.updateRoom({ sessionId: created.sessionId, memberAgentIds: ['architect'] }),
    ).rejects.toMatchObject({ code: 'APSIS_GROUP_BAD_REQUEST' })

    const patched = await adapter.updateRoom({
      sessionId: created.sessionId,
      title: 'Protocol Review v2',
      memberAgentIds: ['editor', 'architect', 'critic'],
      hideHumanIdentity: false,
    })
    expect(patched.title).toBe('Protocol Review v2')
    expect(patched.memberAgentIds).toEqual(['editor', 'architect', 'critic'])
    expect(patched.hideHumanIdentity).toBe(false)

    // 8. Load earlier messages prepends history
    await adapter.loadEarlierMessages('room-arch-review')
    expect(adapter.state.getSnapshot().timelines['room-arch-review']?.hasMore).toBe(false)

    // 9. Delete active room removes it and falls back to remaining room
    await adapter.deleteRoom(created.sessionId)
    snap = adapter.state.getSnapshot()
    expect(snap.rooms.some(r => r.sessionId === created.sessionId)).toBe(false)
    expect(snap.activeRoomId).not.toBe(created.sessionId)

    adapter.dispose()
  })
})

// ---------------------------------------------------------------------------
// 6. createLiveLoungeAdapter (late-binding, hot-disable, SSE race-free drafts,
//    optimistic reconciliation & rollback, profile avatar/accent merge)
// ---------------------------------------------------------------------------

describe('createLiveLoungeAdapter', () => {
  it('supports late-binding, hot-disable degradation -> available:false, strict Cordis proxy, and zero leaked listeners', async () => {
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      defaultRoutingMode: 'mention_and_judge',
      defaultMaxRelayHops: 3,
      humanDisplayName: 'Operator',
      groups: [makeGroupView({ sessionId: 's_room_1', state: 'indexed' })],
    })
    const profileStore = createTestObservable<ApsisAgentProfileSnapshotLike | null>({
      revision: 1,
      defaultAgentId: 'architect',
      activeAgentId: 'architect',
      profiles: [
        {
          agentId: 'architect',
          displayName: 'Architect',
          accentColor: '#88C0D0',
          avatar: '/api/apsis/agents/avatars/architect/a1.png',
        },
        {
          agentId: 'researcher',
          displayName: 'Researcher',
          accentColor: '#97B38B',
        },
      ],
    })
    const memoryStore = createTestObservable<ApsisMemorySnapshotLike | null>({
      revision: 1,
      enabled: true,
      sessionModes: { room_1: 'incognito' },
    })
    const localeStore = createTestObservable({ active: 'zh' })

    const roomStreamUnsub = vi.fn()
    const subscribeRoomStream = vi.fn(() => roomStreamUnsub)
    const openGroup = vi.fn(async () => makeGroupView({ sessionId: 's_room_1', state: 'loaded' }))
    const getMessages = vi.fn(async () => ({
      sessionId: 's_room_1',
      messages: [],
      hasMore: false,
      nextBeforeSeq: null,
    }))

    let activeGroupClient: ApsisGroupChatClientLike | undefined = undefined
    const activeProfileClient: ApsisAgentProfileClientLike = {
      store: profileStore,
      refresh: vi.fn(async () => {}),
    }
    const activeMemoryClient: ApsisMemoryClientLike = {
      store: memoryStore,
      refresh: vi.fn(async () => {}),
    }

    const serviceListeners = new Set<() => void>()

    // Strict Cordis 4 throwing proxy (rejects uninjected direct property reads)
    const ctx = new Proxy<LiveLoungeContextLike>(
      {
        get(name: string) {
          if (name === 'apsisGroupChatClient') return activeGroupClient
          if (name === 'apsisAgentProfileClient') return activeProfileClient
          if (name === 'apsisMemoryClient') return activeMemoryClient
          if (name === 'locale') {
            return {
              getLocale: localeStore.getSnapshot,
              subscribe: localeStore.subscribe,
              setLocale: (id: string) => localeStore.set({ active: id }),
            }
          }
          return undefined
        },
        on(event: string, listener: (...args: unknown[]) => void) {
          if (event === 'internal/service') {
            const fn = () => listener()
            serviceListeners.add(fn)
            return () => {
              serviceListeners.delete(fn)
            }
          }
          return () => {}
        },
      },
      {
        get(target, prop, receiver) {
          if (prop === 'get' || prop === 'on') {
            return Reflect.get(target, prop, receiver)
          }
          throw new Error(`Cordis uninjected service access: ${String(prop)}`)
        },
      },
    )

    // Starts unavailable before @apsis-ai/group-chat mounts
    const adapter = createLiveLoungeAdapter(ctx)
    expect(adapter.state.getSnapshot().available).toBe(false)
    expect(adapter.state.getSnapshot().rooms).toHaveLength(0)
    expect(serviceListeners.size).toBe(1)

    // Late-binding mount of @apsis-ai/group-chat via internal/service
    activeGroupClient = {
      store: groupStore,
      refresh: vi.fn(async () => {}),
      openGroup,
      getMessages,
      subscribeRoomStream,
    }
    for (const fn of serviceListeners) fn()

    expect(adapter.state.getSnapshot().available).toBe(true)
    expect(adapter.state.getSnapshot().rooms).toHaveLength(1)
    expect(groupStore.listenerCount()).toBe(1)

    // Selecting cold indexed room invokes openGroup -> subscribes stream -> loads messages
    await adapter.selectRoom('s_room_1')
    expect(openGroup).toHaveBeenCalledTimes(1)
    expect(subscribeRoomStream).toHaveBeenCalledTimes(1)
    expect(getMessages).toHaveBeenCalledTimes(1)

    // Hot-disable @apsis-ai/group-chat -> disconnects stream & degrades gracefully to available: false
    activeGroupClient = undefined
    for (const fn of serviceListeners) fn()

    expect(adapter.state.getSnapshot().available).toBe(false)
    expect(adapter.state.getSnapshot().rooms).toHaveLength(0)
    expect(roomStreamUnsub).toHaveBeenCalledTimes(1)
    expect(groupStore.listenerCount()).toBe(0)

    // Dispose removes every remaining listener cleanly
    adapter.dispose()
    expect(profileStore.listenerCount()).toBe(0)
    expect(memoryStore.listenerCount()).toBe(0)
    expect(localeStore.listenerCount()).toBe(0)
    expect(serviceListeners.size).toBe(0)
  })

  it('enforces race-free attemptId+agentId liveDrafts, optimistic reconciliation/rollback, and removed-speaker profile merge', async () => {
    const room = makeGroupView({
      sessionId: 'room_race',
      memberAgentIds: ['architect', 'researcher'],
      members: [
        { agentId: 'architect', displayName: 'Architect', bio: 'Systems', accentColor: '#88C0D0' },
        { agentId: 'researcher', displayName: 'Researcher', bio: 'Data', accentColor: '#97B38B' },
      ],
    })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      groups: [room],
    })
    const profileStore = createTestObservable<ApsisAgentProfileSnapshotLike | null>({
      revision: 1,
      profiles: [
        {
          agentId: 'architect',
          displayName: 'Architect',
          accentColor: '#88C0D0',
          avatar: '/api/apsis/agents/avatars/architect/v1.png',
        },
        {
          agentId: 'researcher',
          displayName: 'Researcher',
          accentColor: '#97B38B',
        },
        {
          agentId: 'former-critic',
          displayName: 'Former Critic',
          accentColor: '#C98899',
          avatar: '/api/apsis/agents/avatars/former-critic/v1.png',
        },
      ],
    })

    let emitEvent: ((ev: ApsisGroupRoomStreamEventLike) => void) | null = null
    const sendSpy = vi.fn(async () => ({ accepted: true as const, sessionId: 'room_race', turn: 2, mode: 'agent' as const }))

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      getMessages: vi.fn(async () => ({
        sessionId: 'room_race',
        messages: [
          {
            id: 'msg-removed-1',
            seq: 1,
            role: 'assistant',
            text: 'Earlier note from removed speaker.',
            createdAt: LOUNGE_MOCK_FIXED_NOW_MS - 60_000,
            speaker: {
              messageId: 'msg-removed-1',
              turn: 1,
              agentId: 'former-critic',
              displayName: 'Old Name',
              relayHop: 1,
            },
          },
        ],
        hasMore: false,
        nextBeforeSeq: null,
      })),
      sendMessage: sendSpy,
      subscribeRoomStream: (_sid, listener) => {
        emitEvent = listener
        return () => {
          emitEvent = null
        }
      },
    }

    const ctx: LiveLoungeContextLike = {
      get(name: string) {
        if (name === 'apsisGroupChatClient') return groupClient
        if (name === 'apsisAgentProfileClient') return { store: profileStore }
        return undefined
      },
    }

    const adapter = createLiveLoungeAdapter(ctx)
    await adapter.selectRoom('room_race')
    expect(emitEvent).not.toBeNull()

    // 1. Removed past speaker inherits avatar/accent from profileStore and carries removed: true
    let tl = adapter.state.getSnapshot().timelines['room_race']!
    const pastSpeaker = tl.messages[0]?.speaker
    expect(pastSpeaker?.agentId).toBe('former-critic')
    expect(pastSpeaker?.displayName).toBe('Former Critic')
    expect(pastSpeaker?.accentColor).toBe('#C98899')
    expect(pastSpeaker?.avatar).toBe('/api/apsis/agents/avatars/former-critic/v1.png')
    expect(pastSpeaker?.removed).toBe(true)

    // Profile update dynamically re-enriches removed speaker's avatar & accent in cached timeline
    profileStore.set({
      revision: 2,
      profiles: [
        ...(profileStore.getSnapshot()?.profiles.filter(p => p.agentId !== 'former-critic') ?? []),
        {
          agentId: 'former-critic',
          displayName: 'Former Critic Updated',
          accentColor: '#A393CC',
          avatar: '/api/apsis/agents/avatars/former-critic/v2.png',
        },
      ],
    })
    tl = adapter.state.getSnapshot().timelines['room_race']!
    expect(tl.messages[0]?.speaker?.displayName).toBe('Former Critic Updated')
    expect(tl.messages[0]?.speaker?.accentColor).toBe('#A393CC')
    expect(tl.messages[0]?.speaker?.avatar).toBe('/api/apsis/agents/avatars/former-critic/v2.png')
    expect(tl.messages[0]?.speaker?.removed).toBe(true)

    // 2. Optimistic user message added immediately and reconciled on message_committed (zero duplicates)
    await adapter.sendMessage({ sessionId: 'room_race', text: 'Hello room' })
    tl = adapter.state.getSnapshot().timelines['room_race']!
    expect(tl.messages.filter(m => m.role === 'user')).toHaveLength(1)
    expect(tl.messages.find(m => m.role === 'user')?.optimistic).toBe(true)

    emitEvent!({
      type: 'message_committed',
      sessionId: 'room_race',
      message: {
        id: 'srv-u-2',
        seq: 2,
        role: 'user',
        text: 'Hello room',
        createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
      },
      relay: {
        phase: 'thinking',
        thinkingAgentId: 'architect',
        queuedAgentIds: ['researcher'],
        remainingRelayHops: 2,
      },
    })
    tl = adapter.state.getSnapshot().timelines['room_race']!
    const userMsgs = tl.messages.filter(m => m.role === 'user')
    expect(userMsgs).toHaveLength(1)
    expect(userMsgs[0]?.id).toBe('srv-u-2')
    expect(userMsgs[0]?.optimistic).toBeUndefined()

    // 3. Optimistic rollback on sendMessage failure
    sendSpy.mockRejectedValueOnce(new Error('Backend rejected send'))
    await expect(
      adapter.sendMessage({ sessionId: 'room_race', text: 'Will fail' }),
    ).rejects.toThrow('Backend rejected send')
    tl = adapter.state.getSnapshot().timelines['room_race']!
    expect(tl.messages.some(m => m.text === 'Will fail')).toBe(false)
    expect(tl.error).toContain('Backend rejected send')

    // 4. Race-free attemptId + agentId liveDrafts (cross-speaker delta on mismatched agentId rejected!)
    emitEvent!({
      type: 'stream_start',
      sessionId: 'room_race',
      attemptId: 'att-1',
      agentId: 'architect',
      displayName: 'Architect',
      relayHop: 1,
    })
    emitEvent!({
      type: 'stream_delta',
      sessionId: 'room_race',
      attemptId: 'att-1',
      agentId: 'architect',
      deltaText: 'Part A ',
      deltaReasoning: 'Step 1',
    })
    // Mismatched agentId targeting att-1 MUST be ignored (strict invariant!)
    emitEvent!({
      type: 'stream_delta',
      sessionId: 'room_race',
      attemptId: 'att-1',
      agentId: 'researcher',
      deltaText: 'HIJACKED',
    })
    // Distinct attemptId for researcher stays isolated
    emitEvent!({
      type: 'stream_start',
      sessionId: 'room_race',
      attemptId: 'att-2',
      agentId: 'researcher',
      displayName: 'Researcher',
      relayHop: 2,
    })
    emitEvent!({
      type: 'stream_delta',
      sessionId: 'room_race',
      attemptId: 'att-2',
      agentId: 'researcher',
      deltaText: 'Part B',
    })

    tl = adapter.state.getSnapshot().timelines['room_race']!
    expect(tl.liveDrafts).toHaveLength(2)
    expect(tl.liveDrafts[0]).toMatchObject({
      attemptId: 'att-1',
      agentId: 'architect',
      text: 'Part A ',
      reasoning: 'Step 1',
    })
    expect(tl.liveDrafts[1]).toMatchObject({
      attemptId: 'att-2',
      agentId: 'researcher',
      text: 'Part B',
    })

    // stream_end marks ended without removing until message_committed
    emitEvent!({
      type: 'stream_end',
      sessionId: 'room_race',
      attemptId: 'att-1',
      agentId: 'architect',
    })
    tl = adapter.state.getSnapshot().timelines['room_race']!
    expect(tl.liveDrafts.find(d => d.attemptId === 'att-1')?.ended).toBe(true)

    // message_committed clears att-1 draft while keeping att-2 intact
    emitEvent!({
      type: 'message_committed',
      sessionId: 'room_race',
      message: {
        id: 'srv-a-3',
        seq: 3,
        role: 'assistant',
        text: 'Part A final',
        createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 1000,
        speaker: {
          messageId: 'srv-a-3',
          turn: 2,
          agentId: 'architect',
          displayName: 'Architect',
          relayHop: 1,
        },
      },
    })
    tl = adapter.state.getSnapshot().timelines['room_race']!
    expect(tl.liveDrafts.map(d => d.attemptId)).toEqual(['att-2'])
    expect(tl.messages.some(m => m.id === 'srv-a-3')).toBe(true)

    adapter.dispose()
  })
})

// ---------------------------------------------------------------------------
// 7. session-model.ts filterSessions exclusion of shared group sessions
// ---------------------------------------------------------------------------

describe('session-model filterSessions shared group exclusion', () => {
  it('excludes shared group sessions flagged via isGroup, groupChatSnapshot, or memorySnapshot reason=group', () => {
    const sessions: readonly NavigationSessionItem[] = [
      { id: 's_single_1', title: 'Single Chat 1', agentId: 'default', updatedAt: 4000 },
      { id: 's_group_flag', title: 'Flagged Group', agentId: null, isGroup: true, updatedAt: 5000 },
      { id: 's_group_snap', title: 'Snapshot Group', agentId: null, updatedAt: 6000 },
      { id: 's_group_mem', title: 'Memory Reason Group', agentId: null, updatedAt: 7000 },
      { id: 's_single_2', title: 'Single Chat 2', agentId: 'nova', updatedAt: 3000 },
    ]

    const groupChatSnapshot: ApsisGroupChatSnapshotLike = {
      revision: 1,
      groups: [
        {
          // Deliberately omit s_ prefix to test normalized ID matching
          sessionId: 'group_snap',
          title: 'Snapshot Group',
          memberAgentIds: ['default', 'nova'],
        },
      ],
    }

    const memorySnapshot: ApsisMemorySnapshotLike = {
      revision: 1,
      defaultAgentId: 'default',
      sessionAgents: {
        single_1: 'default',
        single_2: 'nova',
      },
      sessionModeReasons: {
        group_mem: 'group',
      },
    }

    const agentsSnapshot: ApsisAgentProfileSnapshotLike = {
      revision: 1,
      defaultAgentId: 'default',
      activeAgentId: 'default',
      profiles: [
        { agentId: 'default', displayName: 'Default' },
        { agentId: 'nova', displayName: 'Nova' },
      ],
    }

    const allFiltered = filterSessions(sessions, {
      scope: 'all',
      groupChatSnapshot,
      memorySnapshot,
      agentsSnapshot,
    })
    expect(allFiltered.map(s => s.id)).toEqual(['s_single_1', 's_single_2'])

    const defaultFiltered = filterSessions(sessions, {
      scope: 'default',
      groupChatSnapshot,
      memorySnapshot,
      agentsSnapshot,
    })
    expect(defaultFiltered.map(s => s.id)).toEqual(['s_single_1'])

    const novaFiltered = filterSessions(sessions, {
      scope: 'nova',
      groupChatSnapshot,
      memorySnapshot,
      agentsSnapshot,
    })
    expect(novaFiltered.map(s => s.id)).toEqual(['s_single_2'])
  })

  it('[P2-08] excludes incognito group sessions via memorySnapshot.groupSessionIds even when groupChatSnapshot is unavailable', () => {
    const sessions: readonly NavigationSessionItem[] = [
      { id: 's_single_1', title: 'Single Chat', agentId: 'default', updatedAt: 4000 },
      { id: 's_incognito_grp', title: 'Incognito Group', agentId: null, updatedAt: 9000, running: true },
    ]
    const memorySnapshot: ApsisMemorySnapshotLike = {
      revision: 1,
      defaultAgentId: 'default',
      // Incognito room recorded in groupSessionIds without a sessionModeReasons: 'group' entry
      groupSessionIds: ['incognito_grp'],
      sessionModes: { incognito_grp: 'incognito' },
    }
    const agentsSnapshot: ApsisAgentProfileSnapshotLike = {
      revision: 1,
      defaultAgentId: 'default',
      activeAgentId: 'default',
      profiles: [{ agentId: 'default', displayName: 'Default' }],
    }

    expect(isSharedGroupSessionId('s_incognito_grp', null, memorySnapshot)).toBe(true)
    expect(isSharedGroupSessionId('incognito_grp', undefined, memorySnapshot)).toBe(true)
    expect(isSharedGroupSessionId('s_single_1', null, memorySnapshot)).toBe(false)

    const filtered = filterSessions(sessions, {
      scope: 'all',
      groupChatSnapshot: null,
      memorySnapshot,
      agentsSnapshot,
    })
    expect(filtered.map(s => s.id)).toEqual(['s_single_1'])

    const latest = findLatestSessionForAgent(sessions, 'default', memorySnapshot, agentsSnapshot, null)
    expect(latest?.id).toBe('s_single_1')

    const presence = resolveCharacterPresence('default', sessions, memorySnapshot, null, {
      nowMs: 5000,
      agentsSnapshot,
      groupChatSnapshot: null,
    })
    // Running incognito group session must NOT falsely mark single-chat default character as busy
    expect(presence).toBe('awake')

    const navItems = buildCharacterNavItems(
      agentsSnapshot.profiles!,
      sessions,
      memorySnapshot,
      null,
      { nowMs: 5000, agentsSnapshot, groupChatSnapshot: null },
    )
    expect(navItems[0]?.sessions?.map(s => s.id)).toEqual(['s_single_1'])
  })
})

// ---------------------------------------------------------------------------
// 8. Codex Frontend Review Regressions (P1-09, P2-03, P2-04, P2-06, P2-07)
// ---------------------------------------------------------------------------

describe('createLiveLoungeAdapter — Codex Frontend Regressions', () => {
  it('[P1-09] sends both text+attachment and attachment-only payloads intact against the exact 2-arg ApsisGroupChatClientService.sendMessage overload', async () => {
    const room = makeGroupView({ sessionId: 'room_attach' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      groups: [room],
    })

    const capturedActions: Array<Record<string, unknown>> = []

    // Exact runtime overload signature of ApsisGroupChatClientService.sendMessage (length === 2!)
    // Passing 3 positional args (sessionId, text, attachments) would silently drop attachments.
    function productionSendMessageOverload(
      sessionOrInput:
        | string
        | {
            readonly sessionId: string
            readonly text?: string
            readonly attachments?: readonly {
              readonly kind: 'image' | 'file'
              readonly name: string
              readonly mimeType: string
              readonly dataBase64: string
            }[]
          },
      maybePayload?:
        | string
        | {
            readonly text?: string
            readonly attachments?: readonly {
              readonly kind: 'image' | 'file'
              readonly name: string
              readonly mimeType: string
              readonly dataBase64: string
            }[]
          },
    ) {
      const normalized =
        typeof sessionOrInput === 'string'
          ? typeof maybePayload === 'string'
            ? { sessionId: sessionOrInput, text: maybePayload }
            : {
                sessionId: sessionOrInput,
                ...(maybePayload?.text === undefined ? {} : { text: maybePayload.text }),
                ...(maybePayload?.attachments === undefined
                  ? {}
                  : { attachments: maybePayload.attachments }),
              }
          : sessionOrInput
      capturedActions.push({
        action: 'send_message',
        sessionId: normalized.sessionId,
        ...(normalized.text === undefined ? {} : { text: normalized.text }),
        ...(normalized.attachments === undefined ? {} : { attachments: normalized.attachments }),
      })
      return Promise.resolve({
        accepted: true as const,
        sessionId: normalized.sessionId,
        turn: capturedActions.length,
        mode: 'agent' as const,
      })
    }

    expect(productionSendMessageOverload.length).toBe(2)

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      sendMessage: productionSendMessageOverload as ApsisGroupChatClientLike['sendMessage'],
      subscribeRoomStream: () => () => {},
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    const prepared = await prepareLoungeAttachments([
      makeFakeFile('diagram.png', 'image/png', VALID_PNG_BYTES),
      makeFakeFile('notes.md', 'text/markdown', new TextEncoder().encode('# Spec')),
    ])
    expect(prepared.errors).toEqual([])
    expect(prepared.accepted).toHaveLength(2)

    // 1. Text + attachments
    await adapter.sendMessage({
      sessionId: 'room_attach',
      text: 'Please review the attached diagram and notes.',
      attachments: prepared.accepted,
    })

    // 2. Attachment-only (empty text)
    await adapter.sendMessage({
      sessionId: 'room_attach',
      text: '   ',
      attachments: [prepared.accepted[0]!],
    })

    expect(capturedActions).toHaveLength(2)
    expect(capturedActions[0]).toEqual({
      action: 'send_message',
      sessionId: 'room_attach',
      text: 'Please review the attached diagram and notes.',
      attachments: [
        {
          kind: 'image',
          name: 'diagram.png',
          mimeType: 'image/png',
          dataBase64: uint8ArrayToBase64(VALID_PNG_BYTES),
        },
        {
          kind: 'file',
          name: 'notes.md',
          mimeType: 'text/markdown',
          dataBase64: uint8ArrayToBase64(new TextEncoder().encode('# Spec')),
        },
      ],
    })
    expect(capturedActions[1]).toEqual({
      action: 'send_message',
      sessionId: 'room_attach',
      attachments: [
        {
          kind: 'image',
          name: 'diagram.png',
          mimeType: 'image/png',
          dataBase64: uint8ArrayToBase64(VALID_PNG_BYTES),
        },
      ],
    })

    adapter.dispose()
  })

  it('[P2-03] merges delayed get_messages by id without losing SSE-committed messages and backfills across room-switch and reconnect gaps', async () => {
    const roomA = makeGroupView({ sessionId: 'room_a', title: 'Room A' })
    const roomB = makeGroupView({ sessionId: 'room_b', title: 'Room B' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      groups: [roomA, roomB],
    })

    let resolveInitialFetch!: (val: {
      sessionId: string
      messages: Array<{ id: string; seq: number; role: 'user' | 'assistant'; text: string; createdAt: number }>
      hasMore: boolean
      nextBeforeSeq: number | null
    }) => void
    let fetchCountA = 0
    const serverMessagesA = [
      { id: 'm1', seq: 1, role: 'user' as const, text: 'First', createdAt: LOUNGE_MOCK_FIXED_NOW_MS - 30_000 },
      { id: 'm2', seq: 2, role: 'assistant' as const, text: 'Second', createdAt: LOUNGE_MOCK_FIXED_NOW_MS - 20_000 },
    ]

    const streamHandlers = new Map<
      string,
      {
        onEvent: (ev: ApsisGroupRoomStreamEventLike) => void
        onError?: (err: unknown) => void
      }
    >()

    const getMessages = vi.fn((sessionId: string) => {
      if (sessionId === 'room_a') {
        fetchCountA += 1
        if (fetchCountA === 1) {
          return new Promise<{
            sessionId: string
            messages: typeof serverMessagesA
            hasMore: boolean
            nextBeforeSeq: number | null
          }>(resolve => {
            resolveInitialFetch = resolve
          })
        }
        return Promise.resolve({
          sessionId: 'room_a',
          messages: [...serverMessagesA],
          hasMore: false,
          nextBeforeSeq: null,
        })
      }
      return Promise.resolve({
        sessionId,
        messages: [],
        hasMore: false,
        nextBeforeSeq: null,
      })
    })

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      getMessages,
      subscribeRoomStream: (sid, onEvent, opts) => {
        streamHandlers.set(sid, { onEvent, onError: opts?.onError })
        return () => {
          streamHandlers.delete(sid)
        }
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    // 1. Start selecting Room A (get_messages is delayed while SSE is already bound)
    const selectAPromise = adapter.selectRoom('room_a')
    expect(streamHandlers.has('room_a')).toBe(true)

    // SSE delivers newer committed message m3 BEFORE delayed initial get_messages resolves
    streamHandlers.get('room_a')!.onEvent({
      type: 'message_committed',
      sessionId: 'room_a',
      message: {
        id: 'm3',
        seq: 3,
        role: 'assistant',
        text: 'Live SSE committed while fetch in flight',
        createdAt: LOUNGE_MOCK_FIXED_NOW_MS - 10_000,
      },
    })

    // Resolve delayed get_messages returning [m1, m2] -> MUST preserve m3!
    resolveInitialFetch({
      sessionId: 'room_a',
      messages: [...serverMessagesA],
      hasMore: false,
      nextBeforeSeq: null,
    })
    await selectAPromise
    expect(adapter.state.getSnapshot().timelines['room_a']?.messages.map(m => m.id)).toEqual([
      'm1',
      'm2',
      'm3',
    ])

    // 2. Switch to Room B (disconnects Room A SSE stream); Room A gains m4 while away
    await adapter.selectRoom('room_b')
    expect(streamHandlers.has('room_a')).toBe(false)
    serverMessagesA.push(
      { id: 'm3', seq: 3, role: 'assistant', text: 'Live SSE committed while fetch in flight', createdAt: LOUNGE_MOCK_FIXED_NOW_MS - 10_000 },
      { id: 'm4', seq: 4, role: 'assistant', text: 'Missed while viewing Room B', createdAt: LOUNGE_MOCK_FIXED_NOW_MS },
    )

    // Switching back to Room A automatically backfills m4
    await adapter.selectRoom('room_a')
    expect(fetchCountA).toBe(2)
    expect(adapter.state.getSnapshot().timelines['room_a']?.messages.map(m => m.id)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
    ])

    // 3. SSE disconnects (onError) and misses m5; reconnect event automatically triggers backfill
    streamHandlers.get('room_a')!.onError?.(new Error('network blip'))
    serverMessagesA.push({
      id: 'm5',
      seq: 5,
      role: 'assistant',
      text: 'Missed during SSE disconnect',
      createdAt: LOUNGE_MOCK_FIXED_NOW_MS + 5_000,
    })
    streamHandlers.get('room_a')!.onEvent({
      type: 'relay_phase',
      sessionId: 'room_a',
      relay: { phase: 'idle', thinkingAgentId: null, queuedAgentIds: [], remainingRelayHops: 3 },
    })
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
    }
    expect(fetchCountA).toBe(3)
    expect(adapter.state.getSnapshot().timelines['room_a']?.messages.map(m => m.id)).toEqual([
      'm1',
      'm2',
      'm3',
      'm4',
      'm5',
    ])

    adapter.dispose()
  })

  it('[P2-04] never opens a leaked EventSource when disposed while createRoom, cold selectRoom, or deleteRoom is in flight', async () => {
    const coldRoom = makeGroupView({ sessionId: 'room_cold', state: 'indexed' })
    const otherRoom = makeGroupView({ sessionId: 'room_other', state: 'loaded' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      groups: [coldRoom, otherRoom],
    })

    let resolveCreate!: (view: ApsisGroupSessionViewLike) => void
    let resolveOpen!: (view: ApsisGroupSessionViewLike) => void
    let resolveDelete!: (res: { deleted: boolean; sessionId: string }) => void

    const subscribeRoomStream = vi.fn(() => () => {})

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      createGroup: () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveCreate = resolve
        }),
      openGroup: () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveOpen = resolve
        }),
      deleteGroup: () =>
        new Promise<{ deleted: boolean; sessionId: string }>(resolve => {
          resolveDelete = resolve
        }),
      getMessages: vi.fn(async sid => ({
        sessionId: sid,
        messages: [],
        hasMore: false,
        nextBeforeSeq: null,
      })),
      subscribeRoomStream,
    }

    // 1. Dispose while createRoom is in flight
    const adapter1 = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })
    const createPromise = adapter1.createRoom({
      title: 'New Room',
      memberAgentIds: ['architect', 'researcher'],
    })
    adapter1.dispose()
    resolveCreate(makeGroupView({ sessionId: 'room_created' }))
    await createPromise
    expect(subscribeRoomStream).toHaveBeenCalledTimes(0)

    // 2. Dispose while cold selectRoom is in flight
    const adapter2 = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })
    const selectPromise = adapter2.selectRoom('room_cold')
    adapter2.dispose()
    resolveOpen(makeGroupView({ sessionId: 'room_cold', state: 'loaded' }))
    await selectPromise
    expect(subscribeRoomStream).toHaveBeenCalledTimes(0)

    // 3. Dispose while deleteRoom is in flight (must not bind fallback room stream)
    const adapter3 = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })
    const deletePromise = adapter3.deleteRoom('room_other')
    adapter3.dispose()
    resolveDelete({ deleted: true, sessionId: 'room_other' })
    await deletePromise
    expect(subscribeRoomStream).toHaveBeenCalledTimes(0)
  })

  it('[P2-06] reconciles local room and relay overrides against authoritative upstream snapshots without resurrecting deleted rooms or leaving relay stuck speaking', async () => {
    const roomA = makeGroupView({ sessionId: 'room_a', title: 'Room A', state: 'indexed' })
    const roomB = makeGroupView({
      sessionId: 'room_b',
      title: 'Room B',
      state: 'loaded',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        interruptedByUser: false,
        activeTurn: 1,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
      },
    })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      groups: [roomA, roomB],
    })

    let emitStreamEvent: ((ev: ApsisGroupRoomStreamEventLike) => void) | null = null
    const unsubStream = vi.fn()

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      openGroup: async () => ({ ...roomA, state: 'loaded' }),
      createGroup: async () => makeGroupView({ sessionId: 'room_fresh', title: 'Fresh Create' }),
      getMessages: async sid => ({ sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }),
      subscribeRoomStream: (_sid, listener) => {
        emitStreamEvent = listener
        return unsubStream
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    // 1. Open Room A -> enters roomOverrides; external deletion in upstream snapshot must NOT resurrect Room A
    await adapter.selectRoom('room_a')
    expect(adapter.state.getSnapshot().rooms.find(r => r.sessionId === 'room_a')?.state).toBe('loaded')

    groupStore.set({ revision: 2, groups: [roomB] })
    expect(adapter.state.getSnapshot().rooms.map(r => r.sessionId)).toEqual(['room_b'])
    expect(unsubStream).toHaveBeenCalledTimes(1)

    // 2. SSE marks Room B speaking -> enters relayOverrides; authoritative upstream idle snapshot MUST clear it
    await adapter.selectRoom('room_b')
    emitStreamEvent!({
      type: 'relay_phase',
      sessionId: 'room_b',
      relay: {
        phase: 'speaking',
        thinkingAgentId: 'architect',
        activeSpeakerName: 'Architect',
        activeAttemptId: 'att-stale',
        queuedAgentIds: [],
        remainingRelayHops: 2,
      },
    })
    expect(adapter.state.getSnapshot().rooms.find(r => r.sessionId === 'room_b')?.relay.phase).toBe(
      'speaking',
    )

    groupStore.set({
      revision: 3,
      groups: [roomB],
    })
    expect(adapter.state.getSnapshot().rooms.find(r => r.sessionId === 'room_b')?.relay.phase).toBe(
      'idle',
    )

    // 3. Fresh local createRoom survives 1 pre-echo snapshot, clears once echoed, and disappears on subsequent external delete
    await adapter.createRoom({ title: 'Fresh Create', memberAgentIds: ['architect', 'researcher'] })
    expect(adapter.state.getSnapshot().rooms.some(r => r.sessionId === 'room_fresh')).toBe(true)

    // Pre-echo concurrent snapshot (revision 4) without room_fresh: still visible briefly
    groupStore.set({ revision: 4, groups: [roomB] })
    expect(adapter.state.getSnapshot().rooms.some(r => r.sessionId === 'room_fresh')).toBe(true)

    // Echoed snapshot (revision 5) includes room_fresh -> now owned by upstream
    const freshEcho = makeGroupView({ sessionId: 'room_fresh', title: 'Fresh Create' })
    groupStore.set({ revision: 5, groups: [roomB, freshEcho] })
    expect(adapter.state.getSnapshot().rooms.some(r => r.sessionId === 'room_fresh')).toBe(true)

    // Subsequent external deletion (revision 6) removes room_fresh immediately
    groupStore.set({ revision: 6, groups: [roomB] })
    expect(adapter.state.getSnapshot().rooms.map(r => r.sessionId)).toEqual(['room_b'])

    adapter.dispose()
  })

  it('[P2-07] slow cold-room selectRoom never overrides a newer room selection when openGroup resolves late', async () => {
    const coldA = makeGroupView({ sessionId: 'cold_a', state: 'indexed', title: 'Cold A' })
    const hotB = makeGroupView({ sessionId: 'hot_b', state: 'loaded', title: 'Hot B' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      groups: [coldA, hotB],
    })

    let resolveOpenA!: (view: ApsisGroupSessionViewLike) => void
    const subscribedRooms: string[] = []
    const fetchedRooms: string[] = []

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      openGroup: () =>
        new Promise<ApsisGroupSessionViewLike>(resolve => {
          resolveOpenA = resolve
        }),
      getMessages: async sid => {
        fetchedRooms.push(sid)
        return { sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }
      },
      subscribeRoomStream: sid => {
        subscribedRooms.push(sid)
        return () => {}
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    const slowSelectA = adapter.selectRoom('cold_a')
    await adapter.selectRoom('hot_b')
    expect(adapter.state.getSnapshot().activeRoomId).toBe('hot_b')

    resolveOpenA({ ...coldA, state: 'loaded' })
    await slowSelectA

    expect(adapter.state.getSnapshot().activeRoomId).toBe('hot_b')
    expect(subscribedRooms).toEqual(['hot_b'])
    expect(fetchedRooms).toEqual(['hot_b'])

    adapter.dispose()
  })
})

// ---------------------------------------------------------------------------
// 9. Lounge User Persona Plumbing (Live & Mock Adapters)
// ---------------------------------------------------------------------------

describe('Lounge user personas plumbing (live & mock adapters)', () => {
  it('maps userPersonas, defaultUserPersonaId, effectiveHumanDisplayName, and userPersonaMissing in live adapter and forwards userPersonaId on create/update', async () => {
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike | null>({
      revision: 1,
      humanDisplayName: 'Operator',
      groups: [
        makeGroupView({
          sessionId: 'room_p1',
          userPersonaId: 'p_lead',
          effectiveHumanDisplayName: 'Alex Lead',
          effectiveHumanBio: 'Architecture lead',
          effectiveHumanAvatar: '/api/apsis/agents/avatars/user-personas/p_lead/a.png',
          resolvedUserPersonaId: 'p_lead',
          userPersonaMissing: false,
        }),
        makeGroupView({
          sessionId: 'room_missing',
          userPersonaId: 'p_deleted',
          effectiveHumanDisplayName: 'Operator',
          resolvedUserPersonaId: null,
          userPersonaMissing: true,
        }),
      ],
    })
    const profileStore = createTestObservable<ApsisAgentProfileSnapshotLike | null>({
      revision: 1,
      activeUserPersonaId: 'p_lead',
      userPersonas: [
        {
          personaId: 'p_lead',
          displayName: 'Alex Lead',
          bio: 'Architecture lead',
          avatar: '/api/apsis/agents/avatars/user-personas/p_lead/a.png',
        },
        {
          personaId: 'p_design',
          displayName: 'Morgan Design',
          bio: 'Interaction clarity',
        },
      ],
      profiles: [
        { agentId: 'architect', displayName: 'Architect' },
        { agentId: 'researcher', displayName: 'Researcher' },
      ],
    })

    const createCalls: Array<Record<string, unknown>> = []
    const updateCalls: Array<Record<string, unknown>> = []

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      createGroup: async input => {
        createCalls.push({ ...input })
        return makeGroupView({
          sessionId: `room_created_${String(createCalls.length)}`,
          ...(input.userPersonaId ? { userPersonaId: input.userPersonaId } : {}),
        })
      },
      updateRoster: async input => {
        updateCalls.push({ ...input })
        return makeGroupView({
          sessionId: input.sessionId,
          ...(typeof input.userPersonaId === 'string' && input.userPersonaId
            ? {
                userPersonaId: input.userPersonaId,
                resolvedUserPersonaId: input.userPersonaId,
                userPersonaMissing: false,
              }
            : {
                resolvedUserPersonaId: 'p_lead',
                userPersonaMissing: false,
              }),
        })
      },
      subscribeRoomStream: () => () => {},
    }

    const adapter = createLiveLoungeAdapter({
      get(name: string) {
        if (name === 'apsisGroupChatClient') return groupClient
        if (name === 'apsisAgentProfileClient') return { store: profileStore }
        return undefined
      },
    })

    const snap = adapter.state.getSnapshot()
    expect(snap.defaultUserPersonaId).toBe('p_lead')
    expect(snap.userPersonas).toHaveLength(2)
    expect(snap.userPersonas[0]).toMatchObject({
      personaId: 'p_lead',
      displayName: 'Alex Lead',
    })

    const roomP1 = snap.rooms.find(r => r.sessionId === 'room_p1')!
    expect(roomP1.userPersonaId).toBe('p_lead')
    expect(roomP1.effectiveHumanDisplayName).toBe('Alex Lead')
    expect(roomP1.effectiveHumanBio).toBe('Architecture lead')
    expect(roomP1.effectiveHumanAvatar).toBe('/api/apsis/agents/avatars/user-personas/p_lead/a.png')
    expect(roomP1.resolvedUserPersonaId).toBe('p_lead')
    expect(roomP1.userPersonaMissing).toBe(false)

    const roomMissing = snap.rooms.find(r => r.sessionId === 'room_missing')!
    expect(roomMissing.userPersonaId).toBe('p_deleted')
    expect(roomMissing.effectiveHumanDisplayName).toBe('Operator')
    expect(roomMissing.resolvedUserPersonaId).toBeNull()
    expect(roomMissing.userPersonaMissing).toBe(true)

    // createRoom: forwards string when selected, omits when null/empty
    await adapter.createRoom({
      title: 'With Persona',
      memberAgentIds: ['architect', 'researcher'],
      userPersonaId: 'p_design',
    })
    await adapter.createRoom({
      title: 'Follow Global',
      memberAgentIds: ['architect', 'researcher'],
      userPersonaId: null,
    })
    expect(createCalls[0]).toMatchObject({ userPersonaId: 'p_design' })
    expect('userPersonaId' in createCalls[1]!).toBe(false)

    // updateRoom: omits when undefined, forwards string, explicitly sends null when clearing
    await adapter.updateRoom({ sessionId: 'room_p1', title: 'Renamed Only' })
    await adapter.updateRoom({ sessionId: 'room_p1', userPersonaId: 'p_design' })
    await adapter.updateRoom({ sessionId: 'room_p1', userPersonaId: null })
    await adapter.updateRoom({ sessionId: 'room_p1', userPersonaId: '' })

    expect('userPersonaId' in updateCalls[0]!).toBe(false)
    expect(updateCalls[1]).toMatchObject({ sessionId: 'room_p1', userPersonaId: 'p_design' })
    expect(updateCalls[2]).toMatchObject({ sessionId: 'room_p1', userPersonaId: null })
    expect(updateCalls[3]).toMatchObject({ sessionId: 'room_p1', userPersonaId: null })

    adapter.dispose()
  })

  it('populates neutral mock user personas and updates/clears room bindings in createMockLoungeAdapter', async () => {
    const adapter = createMockLoungeAdapter({
      scenario: 'active-chat',
      initialLocale: 'en',
      nowMs: LOUNGE_MOCK_FIXED_NOW_MS,
    })

    const snap = adapter.state.getSnapshot()
    expect(snap.userPersonas.length).toBeGreaterThanOrEqual(2)
    expect(snap.defaultUserPersonaId).toBe('reviewer-alex')

    const archRoom = snap.rooms.find(r => r.sessionId === 'room-arch-review')!
    expect(archRoom.userPersonaId).toBeUndefined()
    expect(archRoom.resolvedUserPersonaId).toBe('reviewer-alex')
    expect(archRoom.effectiveHumanDisplayName).toBe('Alex Chen')
    expect(archRoom.userPersonaMissing).toBe(false)

    const docRoom = snap.rooms.find(r => r.sessionId === 'room-doc-polish')!
    expect(docRoom.userPersonaId).toBe('product-morgan')
    expect(docRoom.effectiveHumanDisplayName).toBe('Morgan Lin')

    // Create room with explicit persona
    const created = await adapter.createRoom({
      title: 'Persona Bound',
      memberAgentIds: ['architect', 'researcher'],
      userPersonaId: 'product-morgan',
    })
    expect(created.userPersonaId).toBe('product-morgan')
    expect(created.effectiveHumanDisplayName).toBe('Morgan Lin')
    expect(created.userPersonaMissing).toBe(false)

    // Clear binding back to follow global default
    const cleared = await adapter.updateRoom({
      sessionId: created.sessionId,
      userPersonaId: null,
    })
    expect(cleared.userPersonaId).toBeUndefined()
    expect(cleared.resolvedUserPersonaId).toBe('reviewer-alex')
    expect(cleared.effectiveHumanDisplayName).toBe('Alex Chen')
    expect(cleared.userPersonaMissing).toBe(false)

    // Unknown persona marks userPersonaMissing: true and falls back to humanDisplayName
    const broken = await adapter.updateRoom({
      sessionId: created.sessionId,
      userPersonaId: 'deleted-persona-id',
    })
    expect(broken.userPersonaId).toBe('deleted-persona-id')
    expect(broken.userPersonaMissing).toBe(true)
    expect(broken.resolvedUserPersonaId).toBeNull()
    expect(broken.effectiveHumanDisplayName).toBe('User')

    adapter.dispose()
  })
})
