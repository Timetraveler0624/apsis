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
  type ApsisGroupTimelineMessageLike,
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
import { formatLoungeError } from '../src/client/lounge/components/LoungeShared.js'
import { checkMedia, hintKey } from '../src/client/chat/MediaHint.js'
import { MEDIA_LIMIT, MEDIA_INLINE_LIMIT, GROUP_MEDIA_UPLOAD_PATH } from '@apsis-ai/core-infra/media'
import {
  createLiveLoungeAdapter,
  detectAllowedImageMagicMime,
  prepareLoungeAttachments,
  uint8ArrayToBase64,
} from '../src/client/lounge/adapters.js'
import {
  createMockLoungeAdapter,
  LOUNGE_MOCK_FIXED_NOW_MS,
} from '../src/client/lounge/mock-adapters.js'
import {
  LoungeMarkdown,
  parseMarkdownBlocks,
  sanitizeMarkdownUrl,
  sanitizeSameOriginImageUrl,
  tokenizeMentions,
  type LoungeMentionTarget,
} from '../src/client/lounge/markdown.js'
import {
  isGroupBusyError,
  isGroupNotFoundError,
  isGroupRetryUnavailableError,
  isGroupStreamClosedError,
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

describe('media preflight and raw upload', () => {
  it('rejects mismatched media and oversize files, but keeps a valid file as a Blob until send', async () => {
    const file = new File(['RIFF1234WAVEdata'], 'note.wav', { type: 'application/octet-stream' })
    const wholeFile = vi.spyOn(file, 'arrayBuffer')
    expect(await checkMedia({ name: 'clip.mp4', size: MEDIA_LIMIT + 1 } as File)).toBe('media.tooLarge')
    const batch = await prepareLoungeAttachments([file, new File(['html'], 'fake.mp4'), new File(['ID3'], 'bad.avi')])
    expect(batch.errors.map(e => e.code)).toEqual(['unsupported_media', 'unsupported_media'])
    expect(batch.accepted[0]?.mediaFile).toBe(file)
    expect(batch.accepted[0]?.dataBase64).toBeUndefined()
    expect(wholeFile).not.toHaveBeenCalled()
    expect(hintKey([{ name: 'video.mov', sizeBytes: MEDIA_INLINE_LIMIT + 1 }],
      [{ audio: true, video: true, supportsLargeFileApi: false }], false)).toBe('media.large')
    const store = createTestObservable({ revision: 1, groups: [makeGroupView()] })
    const sendMessage = vi.fn(async () => ({ accepted: true }))
    const client = { store, sendMessage, subscribeRoomStream: () => () => {} }
    const adapter = createLiveLoungeAdapter({ get: key => key === 'apsisGroupChatClient' ? client : undefined })
    const upload = vi.fn(async () => Response.json({ value: { receiptId: 'r1' } }))
    vi.stubGlobal('fetch', upload)
    try {
      await adapter.sendMessage({ sessionId: 'grp_live_1', attachments: batch.accepted })
      expect(upload).toHaveBeenCalledWith(expect.stringContaining(GROUP_MEDIA_UPLOAD_PATH), expect.objectContaining({ body: file }))
      expect(sendMessage).toHaveBeenCalledWith({ sessionId: 'grp_live_1', attachments: [{ kind: 'media', receiptId: 'r1' }] })
    } finally { adapter.dispose(); vi.unstubAllGlobals() }
  })
})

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
    // V1: verify anti-bleed-through overlay fill & filter applied across popover and tooltip
    for (const filePath of [composerCssPath, sharedCssPath]) {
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
            role: 'assistant' as const,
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
        ...(profileStore.getSnapshot()?.profiles?.filter(p => p.agentId !== 'former-critic') ?? []),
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

// ---------------------------------------------------------------------------
// 11. UX-5 Codex Part B Regressions (Serialized updateRoom, Terminal Stream Closed,
//     Stale liveDrafts Pruning, Compact Refresh Separation, Delete Archive Fallback,
//     True Indentation-Stack Nested Lists & Zero-Implicit-External Image Privacy)
// ---------------------------------------------------------------------------

describe('UX-5 Codex Part B — Live Adapter & Markdown Hardening', () => {
  it('[B-P1-01] serializes concurrent updateRoom calls per room so older responses never overwrite newer state', async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    const initialGroup: ApsisGroupSessionViewLike = {
      sessionId: 'room_serial',
      title: 'Initial',
      topic: '',
      state: 'loaded',
      memberAgentIds: ['arch', 'res'],
      maxRelayHops: 3,
      routingMode: 'mention_and_judge',
      memoryMode: 'readonly',
      hideHumanIdentity: false,
    }
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [initialGroup],
    })
    let serverState: ApsisGroupSessionViewLike = { ...initialGroup }

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async updateRoster(input) {
        const tag = input.hideHumanIdentity !== undefined ? 'hideHuman' : 'title'
        order.push(`start:${tag}`)
        if (tag === 'hideHuman') {
          await firstGate
        }
        serverState = {
          ...serverState,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.hideHumanIdentity !== undefined
            ? { hideHumanIdentity: input.hideHumanIdentity }
            : {}),
        }
        order.push(`end:${tag}`)
        return { ...serverState }
      },
    }

    const ctx: LiveLoungeContextLike = {
      get(name: string) {
        if (name === 'apsisGroupChatClient') return groupClient
        return undefined
      },
    }

    const adapter = createLiveLoungeAdapter(ctx)
    const p1 = adapter.updateRoom({ sessionId: 'room_serial', hideHumanIdentity: true })
    const p2 = adapter.updateRoom({ sessionId: 'room_serial', title: 'Renamed Room' })

    // Second update MUST wait until first completes (strict per-room serialization)
    await Promise.resolve()
    await Promise.resolve()
    expect(order).toEqual(['start:hideHuman'])

    releaseFirst()
    await Promise.all([p1, p2])

    expect(order).toEqual(['start:hideHuman', 'end:hideHuman', 'start:title', 'end:title'])
    const finalRoom = adapter.state.getSnapshot().rooms[0]!
    expect(finalRoom.hideHumanIdentity).toBe(true)
    expect(finalRoom.title).toBe('Renamed Room')
    adapter.dispose()
  })

  it('[B-P2-02, B-P2-03, B-P2-09, B-P3-01] distinguishes APSIS_GROUP_STREAM_CLOSED, prunes stale liveDrafts, isolates compact refresh failures, and respects deleteRoom archivedSessionIds', async () => {
    let subscribeCalls = 0
    let unsubCalls = 0
    let emitEvent: ((ev: ApsisGroupRoomStreamEventLike) => void) | null = null
    let emitError: ((err: unknown) => void) | null = null
    let failNextGetMessages = false

    const makeGroup = (
      id: string,
      title: string,
      state: 'loaded' | 'indexed' = 'loaded',
    ): ApsisGroupSessionViewLike => ({
      sessionId: id,
      title,
      topic: '',
      state,
      memberAgentIds: ['arch', 'res'],
      maxRelayHops: 3,
      routingMode: 'mention_and_judge',
      memoryMode: 'readonly',
      hideHumanIdentity: false,
    })

    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [
        makeGroup('room_1', 'Room 1'),
        makeGroup('room_2_archived', 'Room 2 Archived'),
        makeGroup('room_3_active', 'Room 3 Active'),
      ],
    })

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async getMessages(sessionId) {
        if (failNextGetMessages) {
          failNextGetMessages = false
          throw new Error('Transient reload timeout')
        }
        return {
          sessionId,
          messages: [
            {
              id: 'm1',
              seq: 1,
              role: 'assistant',
              text: 'Final committed answer',
              createdAt: LOUNGE_MOCK_FIXED_NOW_MS,
              speaker: {
                messageId: 'm1',
                turn: 1,
                agentId: 'arch',
                displayName: 'Architect',
                relayHop: 1,
              },
            },
          ],
          hasMore: false,
          nextBeforeSeq: null,
        }
      },
      subscribeRoomStream(_sessionId, onEvent, opts) {
        subscribeCalls += 1
        emitEvent = onEvent
        emitError = opts?.onError ?? null
        return () => {
          unsubCalls += 1
        }
      },
      async invokeAction<T = unknown>(payload: Record<string, unknown>): Promise<T> {
        if (payload.action === 'compact_group') {
          return { compacted: true, compactionId: 'cmp-1', shadowedSeqs: [1, 2] } as T
        }
        return undefined as T
      },
      async deleteGroup(sessionId) {
        const prev = groupStore.getSnapshot()!
        groupStore.set({
          revision: (prev.revision ?? 1) + 1,
          groups: (prev.groups ?? []).filter(g => g.sessionId !== sessionId),
        })
        return { deleted: true, sessionId }
      },
    }

    const ctx: LiveLoungeContextLike = {
      get(name: string) {
        if (name === 'apsisGroupChatClient') return groupClient
        return undefined
      },
    }

    const adapter = createLiveLoungeAdapter(ctx)
    await adapter.selectRoom('room_1')
    expect(subscribeCalls).toBe(1)

    // B-P2-03: Unended liveDraft without stream_end MUST be cleared when relay_phase returns to idle
    emitEvent!({
      type: 'stream_start',
      sessionId: 'room_1',
      attemptId: 'att-orphan',
      agentId: 'arch',
      displayName: 'Architect',
      relayHop: 1,
    })
    emitEvent!({
      type: 'stream_delta',
      sessionId: 'room_1',
      attemptId: 'att-orphan',
      agentId: 'arch',
      deltaText: 'Half-written draft',
    })
    expect(adapter.state.getSnapshot().timelines['room_1']?.liveDrafts).toHaveLength(1)

    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_1',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 0,
      },
    })
    expect(adapter.state.getSnapshot().timelines['room_1']?.liveDrafts).toHaveLength(0)

    // B-P2-02: Transient APSIS_GROUP_STREAM_DISCONNECTED sets streamDisconnected (keeps subscription)
    const transientErr = Object.assign(new Error('transient'), {
      code: 'APSIS_GROUP_STREAM_DISCONNECTED',
    })
    expect(isGroupStreamClosedError(transientErr)).toBe(false)
    emitError!(transientErr)
    expect(adapter.state.getSnapshot().timelines['room_1']?.streamDisconnected).toBe(true)
    expect(adapter.state.getSnapshot().timelines['room_1']?.streamClosed).toBe(false)
    expect(unsubCalls).toBe(0)

    // B-P2-02: Terminal APSIS_GROUP_STREAM_CLOSED unsubscribes dead stream & sets streamClosed: true
    const closedErr = Object.assign(new Error('closed'), { code: 'APSIS_GROUP_STREAM_CLOSED' })
    expect(isGroupStreamClosedError(closedErr)).toBe(true)
    emitError!(closedErr)
    expect(unsubCalls).toBe(1)
    expect(adapter.state.getSnapshot().timelines['room_1']?.streamClosed).toBe(true)
    expect(adapter.state.getSnapshot().timelines['room_1']?.streamDisconnected).toBe(false)

    // Re-selecting room rebuilds fresh EventSource subscription & clears streamClosed
    await adapter.selectRoom('room_1')
    expect(subscribeCalls).toBe(2)
    expect(adapter.state.getSnapshot().timelines['room_1']?.streamClosed).toBe(false)

    // B-P2-09: compactRoom resolves with refreshFailed: true if follow-up getMessages fails
    failNextGetMessages = true
    const compactRes = await adapter.compactRoom('room_1')
    expect(compactRes).toMatchObject({ compacted: true, refreshFailed: true })

    // B-P3-01: deleteRoom with explicit archivedSessionIds skips room_2_archived and selects room_3_active
    await adapter.deleteRoom('room_1', {
      archivedSessionIds: new Set(['room_2_archived']),
    })
    expect(adapter.state.getSnapshot().activeRoomId).toBe('room_3_active')
    adapter.dispose()
  })

  it('[B-P3-04 + Privacy Redline] parses arbitrary multi-level nested lists by indentation stack and never emits <img> for external URLs', () => {
    // Indentation-stack nested lists: 0 -> 3 -> 6 spaces + mixed ordered/unordered
    const nestedMd = [
      '- Root A',
      '   1. Child 1 (3-space indent)',
      '      - Grandchild i (6-space indent)',
      '      - Grandchild ii',
      '   2. Child 2',
      '- Root B',
    ].join('\n')
    const blocks = parseMarkdownBlocks(nestedMd)
    expect(blocks).toHaveLength(1)
    const rootList = blocks[0]!
    expect(rootList.type).toBe('list')
    if (rootList.type === 'list') {
      expect(rootList.ordered).toBe(false)
      expect(rootList.items).toEqual(['Root A', 'Root B'])
      const childList = rootList.nestedItems?.[0]?.children?.[0]
      expect(childList?.type).toBe('list')
      if (childList?.type === 'list') {
        expect(childList.ordered).toBe(true)
        expect(childList.items).toEqual(['Child 1 (3-space indent)', 'Child 2'])
        const grandList = childList.nestedItems?.[0]?.children?.[0]
        expect(grandList?.type).toBe('list')
        if (grandList?.type === 'list') {
          expect(grandList.ordered).toBe(false)
          expect(grandList.items).toEqual(['Grandchild i (6-space indent)', 'Grandchild ii'])
        }
      }
    }

    // Same-origin image sanitizer vs external URL privacy redline
    expect(sanitizeSameOriginImageUrl('/api/apsis/groups/attachments?id=1')).toBe(
      '/api/apsis/groups/attachments?id=1',
    )
    expect(sanitizeSameOriginImageUrl('https://evil.example/tracker.png')).toBeNull()
    expect(sanitizeSameOriginImageUrl('//evil.example/tracker.png')).toBeNull()
    expect(sanitizeSameOriginImageUrl('/api/../secret')).toBeNull()
    expect(sanitizeSameOriginImageUrl('data:image/png;base64,AAA')).toBeNull()

    const html = renderToStaticMarkup(
      createElement(LoungeMarkdown, {
        text: [
          '![local](/api/apsis/groups/attachments?id=42)',
          '![tracker](https://third-party.example/pixel.png)',
          '![proto](//third-party.example/proto.png)',
          '![xss](javascript:alert(1))',
        ].join('\n\n'),
      }),
    )
    // Only the same-origin path renders inline <img>
    expect(html).toContain('<img src="/api/apsis/groups/attachments?id=42" alt="local"')
    expect(html).not.toContain('<img src="https://third-party.example')
    // External https:// image degrades to a safe external link (zero implicit third-party fetch)
    expect(html).toContain('href="https://third-party.example/pixel.png"')
    expect(html).toContain('data-apsis-lounge-external-image-link="true"')
    // Protocol-relative and javascript: schemes render plain alt text only
    expect(html).not.toContain('//third-party.example/proto.png')
    expect(html).not.toContain('javascript:')

    // APSIS_GROUP_RETRY_UNAVAILABLE bilingual error mapping
    const retryErr = Object.assign(new Error('compacted out'), {
      code: 'APSIS_GROUP_RETRY_UNAVAILABLE',
    })
    expect(isGroupRetryUnavailableError(retryErr)).toBe(true)
    expect(formatLoungeError(retryErr, createShellTranslator('zh'))).toBe(
      '该条发言的原上下文已被压缩，无法重试',
    )
    expect(formatLoungeError(retryErr, createShellTranslator('en'))).toBe(
      'The context for this reply was compacted and cannot be retried',
    )
  })
})

// ---------------------------------------------------------------------------
// 12. UX-5 Codex Round 2 Regressions (Serialized updateRoom Per-Step Merge,
//     Backfill Retry Preservation & forceRefresh, Cold-Room Send/Retry Wake,
//     Active Attempt Draft Protection, Structured SSE Error Events &
//     Interleaved Nested List Order)
// ---------------------------------------------------------------------------

describe('UX-5 Codex Round 2 — Live Adapter & Markdown Regressions', () => {
  it('[R2-P2-01] preserves earlier succeeded serialized updateRoom step when a subsequent queued updateRoom rejects', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    const initialGroup: ApsisGroupSessionViewLike = {
      sessionId: 'room_r2_serial',
      title: 'Original Title',
      topic: 'Original Topic',
      state: 'loaded',
      memberAgentIds: ['arch', 'res'],
      maxRelayHops: 3,
      routingMode: 'mention_and_judge',
      memoryMode: 'readonly',
      hideHumanIdentity: false,
    }
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [initialGroup],
    })
    let serverState: ApsisGroupSessionViewLike = { ...initialGroup }

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async updateRoster(input) {
        if (input.title !== undefined) {
          await firstGate
          serverState = { ...serverState, title: input.title }
          return { ...serverState }
        }
        throw new Error('Second queued update rejected by server')
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    const p1 = adapter.updateRoom({ sessionId: 'room_r2_serial', title: 'Committed Step 1' })
    const p2 = adapter.updateRoom({ sessionId: 'room_r2_serial', topic: 'Rejected Step 2' })

    releaseFirst()
    await expect(p1).resolves.toMatchObject({ title: 'Committed Step 1' })
    await expect(p2).rejects.toThrow('Second queued update rejected by server')

    // Req 1's committed title MUST still be reflected in snapshot state even though Req 2 was already queued and failed
    expect(adapter.state.getSnapshot().rooms[0]?.title).toBe('Committed Step 1')
    expect(adapter.state.getSnapshot().rooms[0]?.topic).toBe('Original Topic')
    adapter.dispose()
  })

  it('[R2-P2-02, R2-P2-04, R2-P2-05] preserves needsBackfill on failed reload, forces refresh/rebind via selectRoom(forceRefresh), protects activeAttemptId draft, and records structured SSE error metadata', async () => {
    let subscribeCalls = 0
    let getMessagesCalls = 0
    let failGetMessages = false
    let emitEvent: ((ev: ApsisGroupRoomStreamEventLike) => void) | null = null
    let emitError: ((err: unknown) => void) | null = null
    let serverMessages: ApsisGroupTimelineMessageLike[] = [
      {
        id: 'm-init',
        seq: 1,
        role: 'assistant',
        text: 'First reply from arch',
        createdAt: Date.now(),
        speaker: {
          messageId: 'm-init',
          turn: 1,
          agentId: 'arch',
          displayName: 'Architect',
          relayHop: 1,
        },
      },
    ]

    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [makeGroupView({ sessionId: 'room_r2_stream', state: 'loaded', title: 'Stream Room' })],
    })

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async getMessages(sessionId) {
        getMessagesCalls += 1
        if (failGetMessages) {
          throw new Error('Temporary 503')
        }
        return {
          sessionId,
          messages: serverMessages,
          hasMore: false,
          nextBeforeSeq: null,
        }
      },
      subscribeRoomStream(_sessionId, onEvent, opts) {
        subscribeCalls += 1
        emitEvent = onEvent
        emitError = opts?.onError ?? null
        return () => {}
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    await adapter.selectRoom('room_r2_stream')
    expect(subscribeCalls).toBe(1)
    expect(getMessagesCalls).toBe(1)

    // R2-P2-02 (reconnect backfill failure): disconnect -> reconnect event fails reload -> next event retries backfill!
    emitError!(Object.assign(new Error('drop'), { code: 'APSIS_GROUP_STREAM_DISCONNECTED' }))
    failGetMessages = true
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r2_stream',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
      },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMessagesCalls).toBe(2)

    // Because reload #2 failed, needsBackfillRooms stayed set — next stream event triggers backfill #3!
    failGetMessages = false
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r2_stream',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
      },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMessagesCalls).toBe(3)

    // R2-P2-02 (forceRefresh): even when already loaded & subscribed, selectRoom(id, { forceRefresh: true }) reloads history and rebinds disconnected stream
    emitError!(Object.assign(new Error('drop2'), { code: 'APSIS_GROUP_STREAM_DISCONNECTED' }))
    await adapter.selectRoom('room_r2_stream', { forceRefresh: true })
    expect(subscribeCalls).toBe(2)
    expect(getMessagesCalls).toBe(4)

    // R2-P2-04: activeAttemptId draft MUST NOT be pruned by an adjacent committed message from the same speaker within 2s
    const now = Date.now()
    serverMessages = [
      {
        id: 'm-prev-hop',
        seq: 2,
        role: 'assistant',
        text: 'Earlier hop from arch',
        createdAt: now,
        speaker: {
          messageId: 'm-prev-hop',
          turn: 2,
          agentId: 'arch',
          displayName: 'Architect',
          relayHop: 1,
        },
      },
    ]
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r2_stream',
      relay: {
        phase: 'speaking',
        thinkingAgentId: 'arch',
        activeAttemptId: 'att-active-2',
        queuedAgentIds: [],
        remainingRelayHops: 1,
      },
    })
    emitEvent!({
      type: 'stream_start',
      sessionId: 'room_r2_stream',
      attemptId: 'att-active-2',
      agentId: 'arch',
      displayName: 'Architect',
      relayHop: 2,
    })
    emitEvent!({
      type: 'stream_start',
      sessionId: 'room_r2_stream',
      attemptId: 'att-stale-1',
      agentId: 'arch',
      displayName: 'Architect',
      relayHop: 1,
    })
    await adapter.loadMessages('room_r2_stream')
    const draftsAfterRefresh = adapter.state.getSnapshot().timelines['room_r2_stream']?.liveDrafts ?? []
    expect(draftsAfterRefresh.map(d => d.attemptId)).toEqual(['att-active-2'])

    // R2-P2-05: SSE error event carrying retryOfMessageId + agentId + code is captured in recentStreamErrors
    emitEvent!({
      type: 'error',
      sessionId: 'room_r2_stream',
      code: 'APSIS_GROUP_RETRY_CANCELLED',
      message: 'Retry cancelled before speaker start',
      agentId: 'critic',
      retryOfMessageId: 'msg-fail-9',
    } as ApsisGroupRoomStreamEventLike)
    const errEvents =
      adapter.state.getSnapshot().timelines['room_r2_stream']?.recentStreamErrors ?? []
    expect(errEvents).toHaveLength(1)
    expect(errEvents[0]).toMatchObject({
      code: 'APSIS_GROUP_RETRY_CANCELLED',
      agentId: 'critic',
      retryOfMessageId: 'msg-fail-9',
      message: 'Retry cancelled before speaker start',
    })
    expect(errEvents[0]!.seq).toBeGreaterThan(0)
    adapter.dispose()
  })

  it('[R2-P2-03] direct sendMessage and retrySpeaker on a cold indexed room bind SSE before dispatch and backfill history', async () => {
    const events: string[] = []
    const coldRoom = makeGroupView({ sessionId: 'room_r2_cold', state: 'indexed', title: 'Cold Room' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [coldRoom],
    })

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async openGroup(sid) {
        events.push(`open:${sid}`)
        const loaded = { ...coldRoom, state: 'loaded' as const }
        groupStore.set({ revision: 2, groups: [loaded] })
        return loaded
      },
      subscribeRoomStream(sid) {
        events.push(`sub:${sid}`)
        return () => {}
      },
      async getMessages(sid) {
        events.push(`getMessages:${sid}`)
        return { sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }
      },
      async sendMessage(input) {
        events.push(`send:${input.sessionId}`)
        return { accepted: true, sessionId: input.sessionId, turn: 1, mode: 'direct' }
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    await adapter.sendMessage({ sessionId: 'room_r2_cold', text: 'Wake and stream' })
    await Promise.resolve()

    expect(events).toContain('open:room_r2_cold')
    expect(events).toContain('sub:room_r2_cold')
    expect(events).toContain('getMessages:room_r2_cold')
    expect(events).toContain('send:room_r2_cold')
    // SSE stream MUST be subscribed BEFORE sendMessage fires so live chunks are never missed
    expect(events.indexOf('sub:room_r2_cold')).toBeLessThan(events.indexOf('send:room_r2_cold'))
    adapter.dispose()
  })

  it('[R2-P3-03] preserves exact source order for continuation text interleaved after nested sub-lists', () => {
    const md = [
      '- Before text',
      '  - Nested child A',
      '  - Nested child B',
      '  After text line 1',
      '  After text line 2',
      '- Sibling item',
    ].join('\n')

    const blocks = parseMarkdownBlocks(md)
    expect(blocks).toHaveLength(1)
    const list = blocks[0]!
    expect(list.type).toBe('list')
    if (list.type === 'list') {
      const firstItem = list.nestedItems?.[0]
      expect(firstItem?.parts).toHaveLength(3)
      expect(firstItem?.parts?.[0]).toEqual({ kind: 'text', text: 'Before text' })
      expect(firstItem?.parts?.[1]?.kind).toBe('block')
      expect(firstItem?.parts?.[2]).toEqual({
        kind: 'text',
        text: 'After text line 1\nAfter text line 2',
      })
    }

    const html = renderToStaticMarkup(createElement(LoungeMarkdown, { text: md }))
    const idxBefore = html.indexOf('Before text')
    const idxChildA = html.indexOf('Nested child A')
    const idxCloseSubUl = html.indexOf('</ul>')
    const idxAfter1 = html.indexOf('After text line 1')
    const idxAfter2 = html.indexOf('After text line 2')
    expect(idxBefore).toBeGreaterThan(-1)
    expect(idxChildA).toBeGreaterThan(idxBefore)
    expect(idxCloseSubUl).toBeGreaterThan(idxChildA)
    expect(idxAfter1).toBeGreaterThan(idxCloseSubUl)
    expect(idxAfter2).toBeGreaterThan(idxAfter1)
  })
})

// ---------------------------------------------------------------------------
// 13. UX-5 Codex Round 3 Regressions (Decoupled createRoom Activation,
//     Deleted-Room Timeline Guard, Authoritative pendingRetryMessageIds +
//     relaySyncSeq, Cold-Room Handshake Backfill & Retry Cancel vs Stream Error)
// ---------------------------------------------------------------------------

describe('UX-5 Codex Round 3 — Live Adapter Edge-Case Regressions', () => {
  it('[R3-B-P1-02] createRoom honors shouldActivate=false by inserting room into list without stealing activeRoomId or SSE stream', async () => {
    const existing = makeGroupView({ sessionId: 'room_existing', state: 'loaded', title: 'Existing' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [existing],
    })
    const subscribedRooms: string[] = []
    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async getMessages(sid) {
        return { sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }
      },
      subscribeRoomStream(sid) {
        subscribedRooms.push(sid)
        return () => {}
      },
      async createGroup(input) {
        return makeGroupView({
          sessionId: 'room_created_bg',
          title: input.title ?? 'Created BG',
          state: 'loaded',
        })
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    await adapter.selectRoom('room_existing')
    expect(adapter.state.getSnapshot().activeRoomId).toBe('room_existing')
    expect(subscribedRooms).toEqual(['room_existing'])

    await adapter.createRoom(
      { title: 'Created BG', memberAgentIds: ['architect', 'researcher'] },
      { shouldActivate: () => false },
    )

    const snap = adapter.state.getSnapshot()
    expect(snap.rooms.some(r => r.sessionId === 'room_created_bg')).toBe(true)
    expect(snap.activeRoomId).toBe('room_existing')
    expect(subscribedRooms).toEqual(['room_existing'])
    adapter.dispose()
  })

  it('[R3-B-P2-01] never resurrects timeline for a room deleted while sendMessage is in flight and rejects', async () => {
    const roomA = makeGroupView({ sessionId: 'room_del_race', state: 'loaded', title: 'Room A' })
    const roomB = makeGroupView({ sessionId: 'room_other', state: 'loaded', title: 'Room B' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [roomA, roomB],
    })
    let rejectSend!: (err: Error) => void
    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async getMessages(sid) {
        return { sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }
      },
      subscribeRoomStream: () => () => {},
      sendMessage: () =>
        new Promise((_resolve, reject) => {
          rejectSend = reject
        }),
      async deleteGroup(sid) {
        const prev = groupStore.getSnapshot()!
        groupStore.set({
          revision: (prev.revision ?? 1) + 1,
          groups: (prev.groups ?? []).filter(g => g.sessionId !== sid),
        })
        return { deleted: true, sessionId: sid }
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    await adapter.selectRoom('room_del_race')
    const pendingSend = adapter.sendMessage({ sessionId: 'room_del_race', text: 'In flight' })
    await Promise.resolve()

    await adapter.deleteRoom('room_del_race')
    expect(adapter.state.getSnapshot().timelines['room_del_race']).toBeUndefined()

    rejectSend(new Error('Room deleted during send'))
    await expect(pendingSend).rejects.toThrow('Room deleted during send')

    // Deleted room timeline MUST remain absent (no zombie timeline resurrection)
    expect(adapter.state.getSnapshot().timelines['room_del_race']).toBeUndefined()
    adapter.dispose()
  })

  it('[R3-B-P2-02, R3-B-P2-03, R3-B-P2-04] reconciles pendingRetryMessageIds + relaySyncSeq, closes cold-room SSE handshake gap, isolates APSIS_GROUP_RETRY_CANCELLED from streamError, and clears streamError on loadMessages/clearStreamError', async () => {
    let getMessagesCalls = 0
    let emitEvent: ((ev: ApsisGroupRoomStreamEventLike) => void) | null = null
    const coldRoom = makeGroupView({ sessionId: 'room_r3_cold', state: 'indexed', title: 'Cold R3' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [coldRoom],
    })

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async openGroup(sid) {
        const loaded = { ...coldRoom, state: 'loaded' as const }
        groupStore.set({ revision: 2, groups: [loaded] })
        return loaded
      },
      async getMessages(sid) {
        getMessagesCalls += 1
        return { sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }
      },
      subscribeRoomStream(_sid, onEvent) {
        emitEvent = onEvent
        return () => {}
      },
      async sendMessage(input) {
        return { accepted: true, sessionId: input.sessionId, turn: 1, mode: 'direct' }
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    // R3-B-P2-03: Cold-room direct sendMessage wakes room, binds SSE, and arms first-handshake backfill
    await adapter.sendMessage({ sessionId: 'room_r3_cold', text: 'Quick turn' })
    await new Promise(resolve => setTimeout(resolve, 0))
    const callsBeforeHandshake = getMessagesCalls

    // First SSE handshake relay_phase triggers reconciling getMessages + bumps relaySyncSeq + propagates pendingRetryMessageIds
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r3_cold',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        pendingRetryMessageIds: ['msg-retry-target'],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMessagesCalls).toBe(callsBeforeHandshake + 1)

    const afterHandshake = adapter.state.getSnapshot()
    expect(afterHandshake.rooms[0]?.relay.pendingRetryMessageIds).toEqual(['msg-retry-target'])
    const seq1 = afterHandshake.timelines['room_r3_cold']?.relaySyncSeq ?? 0
    expect(seq1).toBeGreaterThan(0)

    // R3-B-P2-04: APSIS_GROUP_RETRY_CANCELLED records recentStreamErrors WITHOUT polluting persistent streamError
    emitEvent!({
      type: 'error',
      sessionId: 'room_r3_cold',
      code: 'APSIS_GROUP_RETRY_CANCELLED',
      message: 'Retry cancelled by user',
      agentId: 'critic',
      retryOfMessageId: 'msg-retry-target',
    })
    const tlAfterCancel = adapter.state.getSnapshot().timelines['room_r3_cold']!
    expect(tlAfterCancel.streamError).toBeNull()
    expect(tlAfterCancel.recentStreamErrors?.at(-1)).toMatchObject({
      code: 'APSIS_GROUP_RETRY_CANCELLED',
      retryOfMessageId: 'msg-retry-target',
    })

    // Regular execution error DOES set streamError, and clearStreamError + loadMessages both clear it cleanly
    emitEvent!({
      type: 'error',
      sessionId: 'room_r3_cold',
      code: 'GROUP_MODEL_ERROR',
      message: 'Provider rate limited',
    })
    expect(adapter.state.getSnapshot().timelines['room_r3_cold']?.streamError).toBe(
      'Provider rate limited',
    )
    adapter.clearStreamError?.('room_r3_cold')
    expect(adapter.state.getSnapshot().timelines['room_r3_cold']?.streamError).toBeNull()

    emitEvent!({
      type: 'error',
      sessionId: 'room_r3_cold',
      code: 'GROUP_MODEL_ERROR',
      message: 'Transient failure',
    })
    expect(adapter.state.getSnapshot().timelines['room_r3_cold']?.streamError).toBe(
      'Transient failure',
    )
    await adapter.loadMessages('room_r3_cold')
    expect(adapter.state.getSnapshot().timelines['room_r3_cold']?.streamError).toBeNull()

    // Authoritative idle relay_phase with empty pendingRetryMessageIds: [] bumps relaySyncSeq
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r3_cold',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        pendingRetryMessageIds: [],
      },
    })
    const finalSnap = adapter.state.getSnapshot()
    expect(finalSnap.rooms[0]?.relay.pendingRetryMessageIds).toEqual([])
    expect(finalSnap.timelines['room_r3_cold']?.relaySyncSeq).toBeGreaterThan(seq1)
    adapter.dispose()
  })

  it('[R4-A-P2-01, R4-B-P2-03, R4-B-P3-01, R4-B-P3-02, R4-B-P3-03] preserves business streamError across relay_phase, tracks handshake completion for selectRoom+send, guards deleted-room send success, increments streamErrorSeq, and resets appliedUpdateSeq on hot-disable', async () => {
    let getMessagesCalls = 0
    let emitEvent: ((ev: ApsisGroupRoomStreamEventLike) => void) | null = null
    let resolveSend!: (v: { accepted: true; sessionId: string; turn: number; mode: 'direct' }) => void
    const roomA = makeGroupView({ sessionId: 'room_r4_a', state: 'loaded', title: 'R4 A' })
    const roomB = makeGroupView({ sessionId: 'room_r4_b', state: 'loaded', title: 'R4 B' })
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [roomA, roomB],
    })
    let groupClientActive = true
    let updateTitleCount = 0

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async getMessages(sid) {
        getMessagesCalls += 1
        return { sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }
      },
      subscribeRoomStream(_sid, onEvent) {
        emitEvent = onEvent
        return () => {}
      },
      sendMessage(input) {
        if (input.sessionId === 'room_r4_b') {
          return new Promise(resolve => {
            resolveSend = resolve
          })
        }
        return Promise.resolve({ accepted: true, sessionId: input.sessionId, turn: 1, mode: 'direct' })
      },
      async updateRoster(input) {
        updateTitleCount += 1
        return makeGroupView({
          sessionId: input.sessionId,
          title: input.title ?? `Updated ${String(updateTitleCount)}`,
          state: 'loaded',
        })
      },
      async deleteGroup(sid) {
        const prev = groupStore.getSnapshot()!
        groupStore.set({
          revision: (prev.revision ?? 1) + 1,
          groups: (prev.groups ?? []).filter(g => g.sessionId !== sid),
        })
        return { deleted: true, sessionId: sid }
      },
    }

    const serviceListeners = new Set<() => void>()
    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' && groupClientActive ? groupClient : undefined),
      on: (_ev, fn) => {
        serviceListeners.add(fn as () => void)
        return () => serviceListeners.delete(fn as () => void)
      },
    })

    // R4-B-P2-03: selectRoom followed IMMEDIATELY by sendMessage BEFORE first SSE handshake frame arrives
    // MUST still arm handshake backfill via !handshakeCompletedRooms.has(norm)!
    await adapter.selectRoom('room_r4_a')
    expect(getMessagesCalls).toBe(1)
    await adapter.sendMessage({ sessionId: 'room_r4_a', text: 'Immediate send before handshake' })
    // First SSE handshake frame lands -> triggers reconciling getMessages (#2) AND marks handshake completed
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r4_a',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        pendingRetryMessageIds: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMessagesCalls).toBe(2)

    // Subsequent send AFTER handshake completed does NOT trigger redundant handshake backfill on next relay_phase
    await adapter.sendMessage({ sessionId: 'room_r4_a', text: 'Second send after handshake' })
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r4_a',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        pendingRetryMessageIds: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMessagesCalls).toBe(2)

    // R4-A-P2-01 & R4-B-P3-02: Real SSE business error survives trailing idle relay_phase AND increments streamErrorSeq on repeat
    emitEvent!({
      type: 'error',
      sessionId: 'room_r4_a',
      code: 'GROUP_RETRY_ERROR',
      message: 'Provider rate limited',
    })
    const seqErr1 = adapter.state.getSnapshot().timelines['room_r4_a']?.streamErrorSeq ?? 0
    expect(seqErr1).toBeGreaterThan(0)
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r4_a',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        pendingRetryMessageIds: [],
      },
    })
    expect(adapter.state.getSnapshot().timelines['room_r4_a']?.streamError).toBe(
      'Provider rate limited',
    )

    // Second identical-text error bumps streamErrorSeq strictly higher
    emitEvent!({
      type: 'error',
      sessionId: 'room_r4_a',
      code: 'GROUP_RETRY_ERROR',
      message: 'Provider rate limited',
    })
    const seqErr2 = adapter.state.getSnapshot().timelines['room_r4_a']?.streamErrorSeq ?? 0
    expect(seqErr2).toBeGreaterThan(seqErr1)

    // R4-B-P3-01: sendMessage succeeding AFTER room_r4_b was deleted MUST NOT call getMessages or resurrect timeline
    const callsBeforeB = getMessagesCalls
    const pendingSendB = adapter.sendMessage({ sessionId: 'room_r4_b', text: 'Send on deleted B' })
    await Promise.resolve()
    await adapter.deleteRoom('room_r4_b')
    resolveSend({ accepted: true, sessionId: 'room_r4_b', turn: 1, mode: 'direct' })
    await pendingSendB
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMessagesCalls).toBe(callsBeforeB)
    expect(adapter.state.getSnapshot().timelines['room_r4_b']).toBeUndefined()

    // R4-B-P3-03: Hot-disable clears appliedUpdateSeqByRoom paired with updateSeqByRoom so re-enable updates cleanly
    await adapter.updateRoom({ sessionId: 'room_r4_a', title: 'Before Hot Disable' })
    await adapter.updateRoom({ sessionId: 'room_r4_a', title: 'Before Hot Disable 2' })
    expect(adapter.state.getSnapshot().rooms[0]?.title).toBe('Before Hot Disable 2')

    groupClientActive = false
    for (const fn of serviceListeners) fn()
    expect(adapter.state.getSnapshot().available).toBe(false)
    expect(adapter.state.getSnapshot().roomsAuthoritative).toBe(false)

    groupClientActive = true
    for (const fn of serviceListeners) fn()
    await adapter.updateRoom({ sessionId: 'room_r4_a', title: 'After Re-Enable' })
    expect(adapter.state.getSnapshot().rooms[0]?.title).toBe('After Re-Enable')
    adapter.dispose()
  })

  it('[R5-B-P1-01, R5-A-P2-02, R5-B-P2-01, R5-B-P2-02] maps indexReady to roomsAuthoritative, protects newer SSE streamError from delayed loadMessages, isolates updateRoom across serviceGeneration, and reconciles selectRoom handshake gap', async () => {
    const roomA = makeGroupView({ sessionId: 'room_r5_a', state: 'loaded', title: 'Room A' })
    const roomB = makeGroupView({ sessionId: 'room_r5_b', state: 'loaded', title: 'Room B' })
    const groupStore1 = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      indexReady: false,
      groups: [roomA],
    })

    let emitEvent: ((ev: ApsisGroupRoomStreamEventLike) => void) | null = null
    let getMessagesCalls = 0
    let deferNextGetMessages = false
    let resolveDeferredGetMessages!: (res: {
      sessionId: string
      messages: readonly ApsisGroupTimelineMessageLike[]
      hasMore: boolean
      nextBeforeSeq: null
    }) => void
    let serverMessagesA: ApsisGroupTimelineMessageLike[] = []
    let resolveUpdate1!: (v: ApsisGroupSessionViewLike) => void
    let update2CallsOnClient2 = 0

    const groupClient1: ApsisGroupChatClientLike = {
      store: groupStore1,
      getMessages(sid) {
        getMessagesCalls += 1
        if (deferNextGetMessages) {
          deferNextGetMessages = false
          return new Promise(resolve => {
            resolveDeferredGetMessages = resolve
          })
        }
        return Promise.resolve({
          sessionId: sid,
          messages: sid === 'room_r5_a' ? serverMessagesA : [],
          hasMore: false,
          nextBeforeSeq: null,
        })
      },
      subscribeRoomStream(_sid, onEvent) {
        emitEvent = onEvent
        return () => {}
      },
      updateRoster: () =>
        new Promise(resolve => {
          resolveUpdate1 = resolve
        }),
    }

    const groupStore2 = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      indexReady: true,
      groups: [makeGroupView({ sessionId: 'room_r5_a', state: 'loaded', title: 'Fresh Service Title' })],
    })
    const groupClient2: ApsisGroupChatClientLike = {
      store: groupStore2,
      async getMessages(sid) {
        return { sessionId: sid, messages: [], hasMore: false, nextBeforeSeq: null }
      },
      subscribeRoomStream: () => () => {},
      async updateRoster(input) {
        update2CallsOnClient2 += 1
        return makeGroupView({
          sessionId: input.sessionId,
          title: input.title ?? 'Client2',
          state: 'loaded',
        })
      },
    }

    let currentClient: ApsisGroupChatClientLike | undefined = groupClient1
    const serviceListeners = new Set<() => void>()
    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? currentClient : undefined),
      on: (_ev, fn) => {
        serviceListeners.add(fn as () => void)
        return () => serviceListeners.delete(fn as () => void)
      },
    })

    // R5-B-P1-01: indexReady: false -> roomsAuthoritative: false; indexReady: true -> roomsAuthoritative: true
    expect(adapter.state.getSnapshot().available).toBe(true)
    expect(adapter.state.getSnapshot().roomsAuthoritative).toBe(false)
    groupStore1.set({ revision: 2, indexReady: true, groups: [roomA, roomB] })
    expect(adapter.state.getSnapshot().roomsAuthoritative).toBe(true)

    // R5-B-P2-02: Regular selectRoom where get_messages returns BEFORE initial SSE handshake lands
    // reconciles a message committed during the handshake gap once the first handshake frame arrives!
    await adapter.selectRoom('room_r5_a')
    expect(getMessagesCalls).toBe(1)
    // Message commits on server between get_messages return and EventSource handshake completion
    serverMessagesA = [
      {
        id: 'm-gap-retry',
        seq: 1,
        role: 'assistant',
        text: 'Committed during handshake gap',
        createdAt: Date.now(),
        speaker: {
          messageId: 'm-gap-retry',
          turn: 1,
          agentId: 'architect',
          displayName: 'Architect',
          relayHop: 1,
        },
      },
    ]
    emitEvent!({
      type: 'relay_phase',
      sessionId: 'room_r5_a',
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 3,
        pendingRetryMessageIds: [],
      },
    })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(getMessagesCalls).toBe(2)
    expect(
      adapter.state.getSnapshot().timelines['room_r5_a']?.messages.some(m => m.id === 'm-gap-retry'),
    ).toBe(true)

    // R5-A-P2-02: Delayed loadMessages resolving AFTER a newer SSE business error MUST preserve streamError
    deferNextGetMessages = true
    const delayedLoad = adapter.loadMessages('room_r5_a')
    emitEvent!({
      type: 'error',
      sessionId: 'room_r5_a',
      code: 'GROUP_MODEL_ERROR',
      message: 'Newer SSE quota error',
    })
    expect(adapter.state.getSnapshot().timelines['room_r5_a']?.streamError).toBe(
      'Newer SSE quota error',
    )
    resolveDeferredGetMessages({
      sessionId: 'room_r5_a',
      messages: serverMessagesA,
      hasMore: false,
      nextBeforeSeq: null,
    })
    await delayedLoad
    expect(adapter.state.getSnapshot().timelines['room_r5_a']?.streamError).toBe(
      'Newer SSE quota error',
    )

    // R5-B-P2-01: Queued updateRoom calls from an older serviceGeneration MUST NOT write to or override a new service instance
    const staleUpdate1 = adapter.updateRoom({ sessionId: 'room_r5_a', title: 'Stale 1' })
    const staleUpdate2 = adapter.updateRoom({ sessionId: 'room_r5_a', title: 'Stale 2' })
    // Attach rejection assertion early so queued abort never triggers an unhandled rejection warning
    const staleUpdate2Expect = expect(staleUpdate2).rejects.toThrow(
      'Group chat client service is unavailable',
    )
    await new Promise(resolve => setTimeout(resolve, 0))

    // Hot-disable -> rebind fresh service instance
    currentClient = undefined
    for (const fn of serviceListeners) fn()
    currentClient = groupClient2
    for (const fn of serviceListeners) fn()
    expect(adapter.state.getSnapshot().rooms[0]?.title).toBe('Fresh Service Title')

    // Resolve staleUpdate1 from dead service #1 -> must NOT clobber Fresh Service Title, and staleUpdate2 MUST abort without touching client2!
    resolveUpdate1(makeGroupView({ sessionId: 'room_r5_a', title: 'Stale 1', state: 'loaded' }))
    await staleUpdate1
    await staleUpdate2Expect
    expect(update2CallsOnClient2).toBe(0)
    expect(adapter.state.getSnapshot().rooms[0]?.title).toBe('Fresh Service Title')
    adapter.dispose()
  })

  it('[B3-P1-03] makes sendMessage await all in-flight updateRoom calls for the same room and rejects without sending if an update fails', async () => {
    const events: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    let releaseSecond!: () => void
    const secondGate = new Promise<void>(resolve => {
      releaseSecond = resolve
    })
    let shouldFailNextUpdate = false

    const initialGroup = makeGroupView({
      sessionId: 'room_b3_send_sync',
      state: 'loaded',
      title: 'Sync Room',
      topic: 'Old Scenario',
      routingMode: 'mention_and_judge',
    })
    let serverGroup: ApsisGroupSessionViewLike = { ...initialGroup }
    const groupStore = createTestObservable<ApsisGroupChatSnapshotLike>({
      revision: 1,
      groups: [initialGroup],
    })

    const groupClient: ApsisGroupChatClientLike = {
      store: groupStore,
      async updateRoster(input) {
        if (shouldFailNextUpdate) {
          events.push('update:fail')
          throw new Error('Scenario save failed')
        }
        if (input.topic !== undefined) {
          events.push('update:topic:start')
          await firstGate
          serverGroup = { ...serverGroup, topic: input.topic }
          events.push('update:topic:done')
          return { ...serverGroup }
        }
        if (input.routingMode !== undefined) {
          events.push('update:routing:start')
          await secondGate
          serverGroup = { ...serverGroup, routingMode: input.routingMode }
          events.push('update:routing:done')
          return { ...serverGroup }
        }
        return { ...serverGroup }
      },
      async sendMessage(input) {
        events.push(`send:${serverGroup.routingMode}:${input.text ?? ''}`)
        return {
          sessionId: input.sessionId,
          accepted: true,
          turn: 1,
          queued: false,
          interrupted: false,
          userMessageId: 'msg-sync-1',
        }
      },
      async stopRelay() {
        events.push('stopRelay')
        return { sessionId: 'room_b3_send_sync', stopped: true }
      },
    }

    const adapter = createLiveLoungeAdapter({
      get: name => (name === 'apsisGroupChatClient' ? groupClient : undefined),
    })

    // Enqueue scenario + routing updates, then immediately fire sendMessage & stopRelay
    const pTopic = adapter.updateRoom({ sessionId: 'room_b3_send_sync', topic: 'New Scenario' })
    const pRouting = adapter.updateRoom({
      sessionId: 'room_b3_send_sync',
      routingMode: 'mention_only',
    })
    const pSend = adapter.sendMessage({ sessionId: 'room_b3_send_sync', text: 'hello' })
    await Promise.resolve()
    await Promise.resolve()

    // stopRelay MUST NOT be blocked by queued setting updates
    await adapter.stopRelay('room_b3_send_sync', true)
    expect(events).toContain('stopRelay')
    expect(events.some(e => e.startsWith('send:'))).toBe(false)

    releaseFirst()
    await pTopic
    expect(events.some(e => e.startsWith('send:'))).toBe(false)

    releaseSecond()
    await Promise.all([pRouting, pSend])
    expect(events).toEqual([
      'update:topic:start',
      'stopRelay',
      'update:topic:done',
      'update:routing:start',
      'update:routing:done',
      'send:mention_only:hello',
    ])

    // If a queued update fails, sendMessage MUST reject without calling client.sendMessage
    shouldFailNextUpdate = true
    const pFailUpdate = adapter.updateRoom({ sessionId: 'room_b3_send_sync', topic: 'Broken' })
    const pFailSend = adapter.sendMessage({ sessionId: 'room_b3_send_sync', text: 'should not send' })
    await expect(pFailUpdate).rejects.toThrow('Scenario save failed')
    await expect(pFailSend).rejects.toThrow('Scenario save failed')
    expect(events.filter(e => e.startsWith('send:'))).toHaveLength(1)

    adapter.dispose()
  })
})
