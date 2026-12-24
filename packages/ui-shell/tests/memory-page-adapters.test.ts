import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  type ApsisAgentProfileClientLike,
  type ApsisAgentProfileSnapshotLike,
  type ApsisMemoryClientLike,
  type ApsisMemorySnapshotLike,
  type HostObservable,
} from '../src/client/chat/apsis-stores.js'
import { APSIS_SHELL_EN, APSIS_SHELL_ZH, type ApsisShellLocaleKey } from '../src/client/i18n.js'
import {
  createLiveMemoryPageAdapter,
  createMockMemoryPageAdapter,
} from '../src/client/memory-page/adapters.js'
import {
  AGENT_ACCENT_PRESETS,
  assertSafeAvatarDimensions,
  AVATAR_TARGET_SIZE,
  AvatarProcessingError,
  computeAvatarInitial,
  computeCenterSquareCrop,
  DEFAULT_AGENT_ACCENT_HEX,
  estimateBase64DecodedBytes,
  isValidHexColor,
  MAX_AVATAR_DECODED_BYTES,
  normalizeHexColor,
  parseImageDataUrl,
  parseImageDimensionsFromBytes,
  prepareAvatarUploadPayload,
  validateAvatarFile,
  validateAvatarTargetSize,
  type AvatarCanvasLike,
  type AvatarImageSourceLike,
} from '../src/client/memory-page/avatar-utils.js'
import {
  extractAmbiguousBundleSlugs,
  hasAgentsMdOverlapWarning,
  isAmbiguousBundleAgentError,
  isMemoryCasConflictError,
  isMemoryDisabledError,
  isValidAgentSlug,
  MEMORY_PAGE_TABS,
  normalizePersonaStatus,
  resolveMemoryPageDeepLink,
  type LiveMemoryPageContextLike,
  type MockMemoryPageScenario,
} from '../src/client/memory-page/types.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const tokensCssPath = resolve(__dirname, '..', 'src', 'styles', 'tokens.css')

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

function makeBase64OfByteLength(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  bytes.fill(65)
  return Buffer.from(bytes).toString('base64')
}

function makeFakeBlob(type: string, size: number, name = 'avatar.png'): Blob & {
  readonly name: string
  readonly type: string
  readonly size: number
} {
  return {
    name,
    type,
    size,
  } as unknown as Blob & { readonly name: string; readonly type: string; readonly size: number }
}

// ---------------------------------------------------------------------------
// 1. Batch 5 tokens.css & bilingual i18n parity
// ---------------------------------------------------------------------------

describe('Batch 5 tokens.css & i18n contracts', () => {
  it('appends all Batch 5 semantic tokens and 8 calm agent accents to tokens.css', () => {
    const css = readFileSync(tokensCssPath, 'utf8')
    const expectedTokens = [
      '--apsis-memory-nav-w:              228px;',
      '--apsis-memory-avatar-sm:          24px;',
      '--apsis-memory-avatar-md:          40px;',
      '--apsis-memory-avatar-lg:          64px;',
      '--apsis-memory-tab-h:              34px;',
      '--apsis-memory-editor-min-h:       260px;',
      '--apsis-memory-drawer-w:           520px;',
      '--apsis-memory-file-drawer-w:      680px;',
      '--apsis-memory-item-pin-ring:      inset 2px 0 0 var(--apsis-warm);',
      '--apsis-memory-invalid-opacity:    0.62;',
      '--apsis-agent-accent-1:',
      '--apsis-agent-accent-2:',
      '--apsis-agent-accent-3:',
      '--apsis-agent-accent-4:',
      '--apsis-agent-accent-5:',
      '--apsis-agent-accent-6:',
      '--apsis-agent-accent-7:',
      '--apsis-agent-accent-8:',
    ]
    for (const token of expectedTokens) {
      expect(css, `missing token ${token}`).toContain(token)
    }
  })

  it('includes matched neutral ZH/EN keys for settings.memory.openMemoryPage, memoryPage.*, and agentProfile.*', () => {
    expect(APSIS_SHELL_ZH['settings.memory.openMemoryPage']).toBeTruthy()
    expect(APSIS_SHELL_EN['settings.memory.openMemoryPage']).toBeTruthy()

    const batch5Keys = (Object.keys(APSIS_SHELL_ZH) as ApsisShellLocaleKey[]).filter(
      k => k.startsWith('memoryPage.') || k.startsWith('agentProfile.'),
    )
    expect(batch5Keys.length).toBeGreaterThan(150)

    const forbiddenPersonaTerms = /洛洛|Liora|澄澄|Clair|团子|恋人|陪伴/i
    for (const key of batch5Keys) {
      expect(APSIS_SHELL_ZH[key].trim().length, `empty ZH ${key}`).toBeGreaterThan(0)
      expect(APSIS_SHELL_EN[key].trim().length, `empty EN ${key}`).toBeGreaterThan(0)
      expect(APSIS_SHELL_ZH[key]).not.toMatch(forbiddenPersonaTerms)
      expect(APSIS_SHELL_EN[key]).not.toMatch(forbiddenPersonaTerms)
    }
  })
})

// ---------------------------------------------------------------------------
// 2. Deep-link resolver & pure helper utilities
// ---------------------------------------------------------------------------

describe('memory-page types & pure helpers', () => {
  const profiles = [
    { agentId: 'default', displayName: 'Default Assistant' },
    { agentId: 'nova', displayName: 'Nova' },
    { agentId: 'atlas', displayName: 'Atlas' },
  ]

  it('resolves deep links for user-personas, shared, create-agent, explicit tab, away kinds, and fallbacks', () => {
    expect(MEMORY_PAGE_TABS).toEqual(['profile', 'memories'])

    expect(resolveMemoryPageDeepLink({ kind: 'user-personas' }, profiles, 'nova')).toEqual({
      kind: 'user-personas',
    })
    expect(resolveMemoryPageDeepLink({ kind: 'identities' }, profiles, 'nova')).toEqual({
      kind: 'user-personas',
    })
    expect(resolveMemoryPageDeepLink({ kind: 'shared' }, profiles, 'nova')).toEqual({
      kind: 'shared',
    })
    expect(resolveMemoryPageDeepLink({ kind: 'create-agent' }, profiles, 'nova')).toEqual({
      kind: 'create-agent',
    })
    expect(
      resolveMemoryPageDeepLink({ agentId: 'atlas', tab: 'profile' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'atlas',
      tab: 'profile',
    })
    // Legacy 'settings' tab alias falls back cleanly to 'profile' after M5 tab consolidation
    expect(
      resolveMemoryPageDeepLink({ agentId: 'atlas', tab: 'settings' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'atlas',
      tab: 'profile',
    })
    expect(
      resolveMemoryPageDeepLink({ agentId: 'nova', kind: 'growth' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'profile',
    })
    expect(
      resolveMemoryPageDeepLink({ agentId: 'nova', kind: 'dreaming' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'memories',
    })
    expect(
      resolveMemoryPageDeepLink({ agentId: 'nova', kind: 'task' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'memories',
    })
    expect(
      resolveMemoryPageDeepLink({ agentId: 'nova', kind: 'solo' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'memories',
    })
    expect(
      resolveMemoryPageDeepLink({ agentId: 'nova', kind: 'memories' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'memories',
    })
    expect(
      resolveMemoryPageDeepLink({ agentId: 'nova', kind: 'memory' }, profiles, 'default'),
    ).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'memories',
    })
    // Unknown agent falls back to activeAgentId, then first profile; legacy 'growth' maps to 'profile'
    expect(
      resolveMemoryPageDeepLink({ agentId: 'deleted-agent', tab: 'growth' }, profiles, 'nova'),
    ).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'profile',
    })
    expect(resolveMemoryPageDeepLink(undefined, profiles, 'missing-active')).toEqual({
      kind: 'agent',
      agentId: 'default',
      tab: 'profile',
    })
    // Empty profiles list (e.g. still loading) preserves explicit target agentId
    expect(resolveMemoryPageDeepLink({ agentId: 'nova', tab: 'profile' }, [], 'default')).toEqual({
      kind: 'agent',
      agentId: 'nova',
      tab: 'profile',
    })
  })

  it('validates agent slugs, CAS/disabled errors, and personaStatus normalization', () => {
    expect(isValidAgentSlug('default')).toBe(true)
    expect(isValidAgentSlug('nova-2_beta')).toBe(true)
    expect(isValidAgentSlug('Nova')).toBe(false)
    expect(isValidAgentSlug('-bad')).toBe(false)
    expect(isValidAgentSlug('con')).toBe(false)
    expect(isValidAgentSlug('com1')).toBe(false)
    expect(isValidAgentSlug('a'.repeat(49))).toBe(false)

    expect(
      isMemoryCasConflictError(
        Object.assign(new Error('changed'), { code: 'APSIS_MEMORY_CAS_CONFLICT', statusCode: 409 }),
      ),
    ).toBe(true)
    expect(
      isMemoryCasConflictError({ cause: { code: 'APSIS_MEMORY_CAS_CONFLICT' } }),
    ).toBe(true)
    expect(
      isMemoryCasConflictError({ code: 'APSIS_MEMORY_CONFLICT', message: 'memory disabled' }),
    ).toBe(false)
    const cyclic: Record<string, unknown> = { message: 'other' }
    cyclic.cause = cyclic
    expect(isMemoryCasConflictError(cyclic)).toBe(false)

    expect(
      isMemoryDisabledError({ code: 'APSIS_MEMORY_CONFLICT', message: 'Memory is disabled' }),
    ).toBe(true)
    expect(isMemoryDisabledError(new Error('network error'))).toBe(false)

    // Ambiguous bundle agent error & availableSlugs extraction
    const ambiguousErr = Object.assign(new Error('Multiple agents in bundle'), {
      code: 'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT',
      availableSlugs: ['default', 'nova', 'default'],
    })
    expect(isAmbiguousBundleAgentError(ambiguousErr)).toBe(true)
    expect(extractAmbiguousBundleSlugs(ambiguousErr)).toEqual(['default', 'nova'])
    expect(
      extractAmbiguousBundleSlugs({ cause: { availableSlugs: ['alpha', 'beta'] } }),
    ).toEqual(['alpha', 'beta'])
    expect(
      isAmbiguousBundleAgentError({ code: 'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT' }),
    ).toBe(true)
    expect(extractAmbiguousBundleSlugs(cyclic)).toBeNull()
    expect(isAmbiguousBundleAgentError(new Error('other error'))).toBe(false)

    const structured = normalizePersonaStatus({
      state: 'cached_fallback',
      targetFilePath: '/repo/AGENTS.md',
      charCount: 320,
      warning: 'External persona overlaps workspace AGENTS.md',
      lastSyncedAt: '2026-12-01T00:00:00.000Z',
    })
    expect(structured.state).toBe('cached_fallback')
    expect(structured.charCount).toBe(320)
    expect(hasAgentsMdOverlapWarning(structured)).toBe(true)

    const legacy = normalizePersonaStatus('ready', { kind: 'managed', relPath: 'agents/a/SOUL.md' })
    expect(legacy).toEqual({
      state: 'ready',
      targetFilePath: 'agents/a/SOUL.md',
      charCount: 0,
    })
    expect(hasAgentsMdOverlapWarning('ready')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 3. Avatar utilities & accent color presets
// ---------------------------------------------------------------------------

describe('avatar-utils validation, center-crop, < 300 KiB encoding & accent presets', () => {
  it('exposes 8 valid calm hex presets matching tokens.css and i18n keys', () => {
    expect(AGENT_ACCENT_PRESETS).toHaveLength(8)
    for (let i = 0; i < AGENT_ACCENT_PRESETS.length; i += 1) {
      const preset = AGENT_ACCENT_PRESETS[i]!
      expect(preset.tokenVar).toBe(`--apsis-agent-accent-${String(i + 1)}`)
      expect(isValidHexColor(preset.hex)).toBe(true)
      expect(normalizeHexColor(preset.hex.toLowerCase())).toBe(preset.hex.toUpperCase())
      expect(APSIS_SHELL_ZH[preset.labelKey]).toBeTruthy()
      expect(APSIS_SHELL_EN[preset.labelKey]).toBeTruthy()
    }
    expect(isValidHexColor('#fff')).toBe(false)
    expect(isValidHexColor('#GGGGGG')).toBe(false)
    expect(normalizeHexColor('  #88c0d0  ')).toBe('#88C0D0')
    expect(normalizeHexColor('red')).toBeNull()
    expect(DEFAULT_AGENT_ACCENT_HEX).toBe('#88C0D0')
    expect(DEFAULT_AGENT_ACCENT_HEX).toBe(AGENT_ACCENT_PRESETS[1]!.hex)

    // Unified single-character avatar initials (1 CJK char or 1 uppercase Latin char)
    expect(computeAvatarInitial('Assistant')).toBe('A')
    expect(computeAvatarInitial('assistant')).toBe('A')
    expect(computeAvatarInitial('Alex Reviewer')).toBe('A')
    expect(computeAvatarInitial('Default Assistant')).toBe('D')
    expect(computeAvatarInitial('助手伙伴')).toBe('助')
    expect(computeAvatarInitial('', 'nova')).toBe('N')
    expect(computeAvatarInitial('', '')).toBe('·')
    expect(computeAvatarInitial('Nova', 'nova', '/api/apsis/agents/avatars/nova/a.png')).toBe('N')
  })

  it('accepts PNG/JPEG/WebP and rejects SVG, GIF, empty, and oversized files', () => {
    expect(validateAvatarFile({ name: 'a.png', type: 'image/png', size: 1024 })).toEqual({
      ok: true,
      mimeType: 'image/png',
    })
    expect(validateAvatarFile({ name: 'b.jpg', type: 'image/jpeg', size: 2048 })).toEqual({
      ok: true,
      mimeType: 'image/jpeg',
    })
    expect(validateAvatarFile({ name: 'c.webp', type: 'image/webp', size: 512 })).toEqual({
      ok: true,
      mimeType: 'image/webp',
    })
    expect(validateAvatarFile({ name: 'fallback.jpeg', type: '', size: 1000 })).toEqual({
      ok: true,
      mimeType: 'image/jpeg',
    })

    // Reject SVG by MIME or extension even when MIME is spoofed
    expect(validateAvatarFile({ name: 'icon.svg', type: 'image/svg+xml', size: 500 })).toMatchObject({
      ok: false,
      code: 'unsupported_type',
    })
    expect(validateAvatarFile({ name: 'spoofed.svg', type: 'image/png', size: 500 })).toMatchObject({
      ok: false,
      code: 'unsupported_type',
    })
    expect(validateAvatarFile({ name: 'anim.gif', type: 'image/gif', size: 500 })).toMatchObject({
      ok: false,
      code: 'unsupported_type',
    })
    expect(validateAvatarFile({ name: 'empty.png', type: 'image/png', size: 0 })).toMatchObject({
      ok: false,
      code: 'empty_file',
    })
    expect(
      validateAvatarFile({ name: 'huge.png', type: 'image/png', size: 20 * 1024 * 1024 }),
    ).toMatchObject({
      ok: false,
      code: 'file_too_large',
    })
  })

  it('computes square center-crop geometry and base64 byte sizes accurately', () => {
    expect(computeCenterSquareCrop(1000, 500)).toEqual({
      sx: 250,
      sy: 0,
      sw: 500,
      sh: 500,
      targetSize: AVATAR_TARGET_SIZE,
    })
    expect(computeCenterSquareCrop(400, 800, 128)).toEqual({
      sx: 0,
      sy: 200,
      sw: 400,
      sh: 400,
      targetSize: 128,
    })
    expect(() => computeCenterSquareCrop(0, 100)).toThrow(AvatarProcessingError)

    const b64 = makeBase64OfByteLength(1234)
    expect(estimateBase64DecodedBytes(b64)).toBe(1234)
    expect(parseImageDataUrl(`data:image/webp;base64,${b64}`)).toEqual({
      mimeType: 'image/webp',
      dataBase64: b64,
    })
    expect(parseImageDataUrl('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull()
  })

  it('center-crops to 256x256, steps down formats to guarantee < 300 KiB, and closes image handles', async () => {
    const drawImage = vi.fn()
    const clearRect = vi.fn()
    const close = vi.fn()

    const hugeBase64 = makeBase64OfByteLength(MAX_AVATAR_DECODED_BYTES + 2048)
    const compactBase64 = makeBase64OfByteLength(48 * 1024)

    const toDataURL = vi.fn((mime?: string, quality?: number) => {
      // Simulate PNG exceeding 300 KiB and WebP succeeding cleanly under 300 KiB
      if (mime === 'image/png') {
        return `data:image/png;base64,${hugeBase64}`
      }
      if (mime === 'image/webp' && quality !== undefined && quality <= 0.82) {
        return `data:image/webp;base64,${compactBase64}`
      }
      return `data:image/jpeg;base64,${compactBase64}`
    })

    const mockCanvas: AvatarCanvasLike = {
      width: 0,
      height: 0,
      getContext: () => ({
        clearRect,
        drawImage,
      }),
      toDataURL,
    }

    const result = await prepareAvatarUploadPayload(makeFakeBlob('image/png', 120_000, 'photo.png'), {
      createCanvas: () => mockCanvas,
      decodeImage: async (): Promise<AvatarImageSourceLike> => ({
        width: 1200,
        height: 800,
        source: {} as CanvasImageSource,
        close,
      }),
    })

    expect(mockCanvas.width).toBe(256)
    expect(mockCanvas.height).toBe(256)
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 200, 0, 800, 800, 0, 0, 256, 256)
    expect(result.mimeType).toBe('image/webp')
    expect(result.byteLength).toBe(48 * 1024)
    expect(result.byteLength).toBeLessThan(MAX_AVATAR_DECODED_BYTES)
    expect(result.width).toBe(256)
    expect(result.height).toBe(256)
    expect(close).toHaveBeenCalledTimes(1)

    // Rejects when every candidate exceeds 300 KiB and still closes decoded image
    const closeOnFail = vi.fn()
    await expect(
      prepareAvatarUploadPayload(makeFakeBlob('image/jpeg', 500_000, 'photo.jpg'), {
        createCanvas: () => ({
          width: 0,
          height: 0,
          getContext: () => ({ clearRect: vi.fn(), drawImage: vi.fn() }),
          toDataURL: () => `data:image/jpeg;base64,${hugeBase64}`,
        }),
        decodeImage: async () => ({
          width: 512,
          height: 512,
          source: {} as CanvasImageSource,
          close: closeOnFail,
        }),
      }),
    ).rejects.toMatchObject({ code: 'output_too_large' })
    expect(closeOnFail).toHaveBeenCalledTimes(1)

    // Rejects SVG before decodeImage is ever called
    const decodeSpy = vi.fn()
    await expect(
      prepareAvatarUploadPayload(makeFakeBlob('image/svg+xml', 500, 'vector.svg'), {
        decodeImage: decodeSpy,
      }),
    ).rejects.toMatchObject({ code: 'unsupported_type' })
    expect(decodeSpy).not.toHaveBeenCalled()
  })

  it('[P2-10] validates targetSize bounds and rejects oversized PNG/JPEG/WebP headers before browser decode', async () => {
    // targetSize bounds [32, 512] integer only
    expect(validateAvatarTargetSize(undefined)).toBe(256)
    expect(validateAvatarTargetSize(32)).toBe(32)
    expect(validateAvatarTargetSize(512)).toBe(512)
    expect(() => validateAvatarTargetSize(16)).toThrow(AvatarProcessingError)
    expect(() => validateAvatarTargetSize(1024)).toThrow(AvatarProcessingError)
    expect(() => validateAvatarTargetSize(128.5)).toThrow(AvatarProcessingError)
    expect(() => validateAvatarTargetSize(Number.NaN)).toThrow(AvatarProcessingError)
    expect(() => assertSafeAvatarDimensions(9000, 100)).toThrow(AvatarProcessingError)
    expect(() => assertSafeAvatarDimensions(6000, 5000)).toThrow(AvatarProcessingError)

    const buildPngHeader = (width: number, height: number): Uint8Array => {
      const buf = new Uint8Array(32)
      buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
      const view = new DataView(buf.buffer)
      view.setUint32(8, 13, false)
      buf.set([0x49, 0x48, 0x44, 0x52], 12) // IHDR
      view.setUint32(16, width, false)
      view.setUint32(20, height, false)
      return buf
    }

    const buildJpegHeader = (width: number, height: number): Uint8Array => {
      const buf = new Uint8Array(24)
      // SOI + APP0(len=4) + SOF0(len=11, precision=8, height, width)
      buf.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0], 0)
      const view = new DataView(buf.buffer)
      view.setUint16(10, 11, false)
      buf[12] = 8
      view.setUint16(13, height, false)
      view.setUint16(15, width, false)
      return buf
    }

    const buildWebpVp8xHeader = (width: number, height: number): Uint8Array => {
      const buf = new Uint8Array(30)
      buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
      const view = new DataView(buf.buffer)
      view.setUint32(4, 22, true)
      buf.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
      buf.set([0x56, 0x50, 0x38, 0x58], 12) // VP8X
      view.setUint32(16, 10, true)
      const wMinus1 = width - 1
      const hMinus1 = height - 1
      buf[24] = wMinus1 & 0xff
      buf[25] = (wMinus1 >>> 8) & 0xff
      buf[26] = (wMinus1 >>> 16) & 0xff
      buf[27] = hMinus1 & 0xff
      buf[28] = (hMinus1 >>> 8) & 0xff
      buf[29] = (hMinus1 >>> 16) & 0xff
      return buf
    }

    const buildWebpVp8lHeader = (width: number, height: number): Uint8Array => {
      const buf = new Uint8Array(25)
      buf.set([0x52, 0x49, 0x46, 0x46], 0)
      const view = new DataView(buf.buffer)
      view.setUint32(4, 17, true)
      buf.set([0x57, 0x45, 0x42, 0x50], 8)
      buf.set([0x56, 0x50, 0x38, 0x4c], 12) // VP8L
      view.setUint32(16, 5, true)
      buf[20] = 0x2f
      const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
      view.setUint32(21, bits >>> 0, true)
      return buf
    }

    const buildWebpVp8Header = (width: number, height: number): Uint8Array => {
      const buf = new Uint8Array(30)
      buf.set([0x52, 0x49, 0x46, 0x46], 0)
      const view = new DataView(buf.buffer)
      view.setUint32(4, 22, true)
      buf.set([0x57, 0x45, 0x42, 0x50], 8)
      buf.set([0x56, 0x50, 0x38, 0x20], 12) // 'VP8 '
      view.setUint32(16, 10, true)
      buf[20] = 0x00 // keyframe bit 0 == 0
      buf[23] = 0x9d
      buf[24] = 0x01
      buf[25] = 0x2a
      view.setUint16(26, width & 0x3fff, true)
      view.setUint16(28, height & 0x3fff, true)
      return buf
    }

    expect(parseImageDimensionsFromBytes(buildPngHeader(640, 480))).toEqual({
      width: 640,
      height: 480,
      mimeType: 'image/png',
    })
    expect(parseImageDimensionsFromBytes(buildJpegHeader(1024, 768))).toEqual({
      width: 1024,
      height: 768,
      mimeType: 'image/jpeg',
    })
    expect(parseImageDimensionsFromBytes(buildWebpVp8xHeader(512, 256))).toEqual({
      width: 512,
      height: 256,
      mimeType: 'image/webp',
    })
    expect(parseImageDimensionsFromBytes(buildWebpVp8lHeader(320, 240))).toEqual({
      width: 320,
      height: 240,
      mimeType: 'image/webp',
    })
    expect(parseImageDimensionsFromBytes(buildWebpVp8Header(400, 300))).toEqual({
      width: 400,
      height: 300,
      mimeType: 'image/webp',
    })

    const toRealBlob = (bytes: Uint8Array, type: string, name: string) =>
      Object.assign(new Blob([bytes.buffer as ArrayBuffer], { type }), { name })

    const decodeSpy = vi.fn()

    // Invalid explicit targetSize rejects before decode
    await expect(
      prepareAvatarUploadPayload(toRealBlob(buildPngHeader(256, 256), 'image/png', 'ok.png'), {
        targetSize: 1024,
        decodeImage: decodeSpy,
      }),
    ).rejects.toMatchObject({ code: 'invalid_dimensions' })
    expect(decodeSpy).not.toHaveBeenCalled()

    // Oversized PNG (>8192 edge) rejects BEFORE decodeImage
    await expect(
      prepareAvatarUploadPayload(toRealBlob(buildPngHeader(9000, 512), 'image/png', 'wide.png'), {
        decodeImage: decodeSpy,
      }),
    ).rejects.toMatchObject({ code: 'invalid_dimensions' })
    expect(decodeSpy).not.toHaveBeenCalled()

    // Oversized JPEG (>25 MP pixel count: 6000x5000 = 30 MP) rejects BEFORE decodeImage
    await expect(
      prepareAvatarUploadPayload(toRealBlob(buildJpegHeader(6000, 5000), 'image/jpeg', 'bomb.jpg'), {
        decodeImage: decodeSpy,
      }),
    ).rejects.toMatchObject({ code: 'invalid_dimensions' })
    expect(decodeSpy).not.toHaveBeenCalled()

    // Oversized WebP VP8X (>8192 edge) rejects BEFORE decodeImage
    await expect(
      prepareAvatarUploadPayload(
        toRealBlob(buildWebpVp8xHeader(8193, 200), 'image/webp', 'wide.webp'),
        { decodeImage: decodeSpy },
      ),
    ).rejects.toMatchObject({ code: 'invalid_dimensions' })
    expect(decodeSpy).not.toHaveBeenCalled()

    // Oversized decoded dimensions still caught if header preflight wasn't present
    const closeSpy = vi.fn()
    await expect(
      prepareAvatarUploadPayload(makeFakeBlob('image/png', 1000, 'opaque.png'), {
        decodeImage: async () => ({
          width: 7000,
          height: 4000,
          source: {} as CanvasImageSource,
          close: closeSpy,
        }),
      }),
    ).rejects.toMatchObject({ code: 'invalid_dimensions' })
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// 4. Live Memory Page Adapter (Cordis softService, rebind, fail-closed, dispose)
// ---------------------------------------------------------------------------

describe('createLiveMemoryPageAdapter', () => {
  it('handles strict Cordis throwing proxies, dynamic internal/service rebinding, and zero leaked listeners on dispose', async () => {
    const memStore1 = createTestObservable<ApsisMemorySnapshotLike | null>({
      revision: 1,
      enabled: true,
      autoDreamOnIdle: true,
      defaultAgentId: 'default',
      agents: {},
    })
    const memStore2 = createTestObservable<ApsisMemorySnapshotLike | null>({
      revision: 2,
      enabled: false,
      autoDreamOnIdle: false,
      defaultAgentId: 'default',
      agents: {},
    })
    const agentStore1 = createTestObservable<ApsisAgentProfileSnapshotLike | null>({
      revision: 1,
      defaultAgentId: 'default',
      activeAgentId: 'default',
      profiles: [{ agentId: 'default', displayName: 'Default' }],
    })

    const formObs = createTestObservable({
      status: 'ready' as const,
      value: { enabled: true, autoDreamOnIdle: true } as Record<string, unknown>,
      writable: true,
    })
    const formSet = vi.fn(async (field: string, val: unknown) => {
      formObs.set({
        status: 'ready',
        value: { ...formObs.getSnapshot().value, [field]: val },
        writable: true,
      })
      return true
    })
    const memoryForm = {
      getSnapshot: formObs.getSnapshot,
      subscribe: formObs.subscribe,
      set: formSet,
    }

    const localeObs = createTestObservable({ active: 'zh' })
    const setLocaleSpy = vi.fn((id: string) => localeObs.set({ active: id }))

    const memRefresh1 = vi.fn(async () => {})
    const memRefresh2 = vi.fn(async () => {})
    const agentRefresh = vi.fn(async () => {})

    let activeMemClient: ApsisMemoryClientLike | undefined = {
      store: memStore1,
      refresh: memRefresh1,
    }
    let activeAgentClient: ApsisAgentProfileClientLike | undefined = {
      store: agentStore1,
      refresh: agentRefresh,
    }

    const serviceEventListeners = new Set<() => void>()
    const modelCatalogSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        groups: [
          {
            id: 'deepseek-official',
            name: 'DeepSeek',
            models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
          },
        ],
      },
    }))

    // Strict proxy that throws on direct uninjected property access (simulates Cordis 4!)
    const ctx = new Proxy<LiveMemoryPageContextLike>(
      {
        get(name: string) {
          if (name === 'apsisMemoryClient') return activeMemClient
          if (name === 'apsisAgentProfileClient') return activeAgentClient
          if (name === 'configForms') return { get: (id: string) => (id === 'apsis-memory' ? memoryForm : undefined) }
          if (name === 'locale') {
            return {
              getLocale: localeObs.getSnapshot,
              subscribe: localeObs.subscribe,
              setLocale: setLocaleSpy,
            }
          }
          if (name === 'remote.session') return { modelCatalog: modelCatalogSpy }
          return undefined
        },
        on(event: string, listener: (...args: unknown[]) => void) {
          if (event === 'internal/service') {
            const fn = () => listener()
            serviceEventListeners.add(fn)
            return () => {
              serviceEventListeners.delete(fn)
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

    const adapter = createLiveMemoryPageAdapter(ctx)
    expect(adapter.state.getSnapshot().memoryAvailable).toBe(true)
    expect(adapter.state.getSnapshot().profilesAvailable).toBe(true)
    expect(adapter.state.getSnapshot().memoryEnabled).toBe(true)
    expect(adapter.state.getSnapshot().memoryEnabledWritable).toBe(true)
    expect(adapter.locale.getSnapshot()).toBe('zh')
    expect(memStore1.listenerCount()).toBe(1)
    expect(agentStore1.listenerCount()).toBe(1)
    expect(formObs.listenerCount()).toBe(1)
    expect(localeObs.listenerCount()).toBe(1)
    expect(serviceEventListeners.size).toBe(1)

    // Locale mirror reacts to DSH locale changes
    adapter.setLocale?.('en')
    expect(setLocaleSpy).toHaveBeenCalledWith('en')
    expect(adapter.locale.getSnapshot()).toBe('en')

    // Master toggle delegates to configForms.get('apsis-memory').set('enabled', false)
    await adapter.setMemoryEnabled(false)
    expect(formSet).toHaveBeenCalledWith('enabled', false)
    expect(memRefresh1).toHaveBeenCalledTimes(1)
    expect(adapter.state.getSnapshot().memoryEnabled).toBe(false)

    // Model catalog loads cleanly via remote.session.modelCatalog()
    const groups = await adapter.loadModelCatalog()
    expect(modelCatalogSpy).toHaveBeenCalledTimes(1)
    expect(groups).toHaveLength(1)
    expect(adapter.state.getSnapshot().modelCatalogStatus).toBe('ready')

    // Hot-reload memory client -> Cordis emits internal/service -> rebinds cleanly without leaking memStore1
    activeMemClient = { store: memStore2, refresh: memRefresh2 }
    for (const fn of serviceEventListeners) fn()
    expect(memStore1.listenerCount()).toBe(0)
    expect(memStore2.listenerCount()).toBe(1)
    expect(adapter.state.getSnapshot().memorySnapshot?.revision).toBe(2)

    await adapter.refresh()
    expect(memRefresh2).toHaveBeenCalledTimes(1)
    expect(agentRefresh).toHaveBeenCalledTimes(1)

    // Dispose cleans up every single subscription (zero leaked listeners)
    adapter.dispose()
    expect(memStore1.listenerCount()).toBe(0)
    expect(memStore2.listenerCount()).toBe(0)
    expect(agentStore1.listenerCount()).toBe(0)
    expect(formObs.listenerCount()).toBe(0)
    expect(localeObs.listenerCount()).toBe(0)
    expect(serviceEventListeners.size).toBe(0)
  })

  it('enforces fail-closed setMemoryEnabled across read-only forms, remote.settings fallback, and unavailable host', async () => {
    // Case 1: Read-only configForms fails closed
    const readOnlyForm = {
      getSnapshot: () => ({ status: 'ready' as const, value: { enabled: true }, writable: false }),
      subscribe: () => () => {},
      set: vi.fn(async () => true),
    }
    const roAdapter = createLiveMemoryPageAdapter({
      get(name) {
        if (name === 'configForms') return { get: () => readOnlyForm }
        return undefined
      },
    })
    expect(roAdapter.state.getSnapshot().memoryEnabledWritable).toBe(false)
    await expect(roAdapter.setMemoryEnabled(false)).rejects.toThrow(/read-only/i)
    expect(readOnlyForm.set).not.toHaveBeenCalled()
    roAdapter.dispose()

    // Case 2: Fallback to remote.settings.mutate when configForms is unavailable
    const mutateSpy = vi.fn(async () => ({ ok: true as const, value: { ns: 'apsis-memory', value: { enabled: false }, revision: 4 } }))
    const describeSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        writable: true,
        namespaces: [{ ns: 'apsis-memory', value: { enabled: true }, revision: 3 }],
      },
    }))
    const memRefresh = vi.fn(async () => {})
    const remoteAdapter = createLiveMemoryPageAdapter({
      get(name) {
        if (name === 'apsisMemoryClient') {
          return {
            store: createTestObservable<ApsisMemorySnapshotLike | null>({ enabled: true }),
            refresh: memRefresh,
          }
        }
        if (name === 'remote.settings') {
          return { describe: describeSpy, mutate: mutateSpy }
        }
        return undefined
      },
    })
    expect(remoteAdapter.state.getSnapshot().memoryEnabledWritable).toBe(true)
    await remoteAdapter.setMemoryEnabled(false)
    expect(describeSpy).toHaveBeenCalledTimes(1)
    expect(mutateSpy).toHaveBeenCalledWith(
      'apsis-memory',
      [{ op: 'set', path: ['enabled'], value: false }],
      3,
    )
    expect(memRefresh).toHaveBeenCalledTimes(1)
    remoteAdapter.dispose()

    // Case 3: Neither configForms nor remote.settings available -> fails closed
    const emptyAdapter = createLiveMemoryPageAdapter({ get: () => undefined })
    expect(emptyAdapter.state.getSnapshot().memoryEnabledWritable).toBe(false)
    await expect(emptyAdapter.setMemoryEnabled(true)).rejects.toThrow(/unavailable/i)
    emptyAdapter.dispose()
  })

  it('wires all Wave 1 memory and agent-profile actions and mirrors an explicit localeObservable', async () => {
    const listMemoryItems = vi.fn(async () => ({ agentId: 'default', scope: 'agent' as const, items: [], total: 0, hasMore: false }))
    const searchMemory = vi.fn(async () => ({ agentId: 'default', query: 'ts', hits: [], total: 0, timedOut: false, shortCircuitedGreeting: false, elapsedMs: 5 }))
    const rememberItem = vi.fn(async () => ({ saved: true, itemId: 'm_1' }))
    const updateMemoryItem = vi.fn(async () => ({ item: { itemId: 'm_1' } as never }))
    const forgetItem = vi.fn(async () => ({ found: true, itemId: 'm_1', agentId: 'default', refreshedDerivedPages: [] }))
    const listMemoryFiles = vi.fn(async () => ({ agentId: 'default', files: [] }))
    const readMemoryFile = vi.fn(async () => ({ relPath: 'agents/default/CORE.md', content: '# CORE', sizeBytes: 6, mtimeMs: 1, truncated: false }))
    const listTombstones = vi.fn(async () => ({ agentId: 'default', scope: 'agent' as const, entries: [], total: 0 }))
    const listGrowthProposals = vi.fn(async () => [])
    const reviewGrowthProposal = vi.fn(async () => ({ proposal: { id: 'gp_1' }, applied: true }))
    const listMemPersonaVersions = vi.fn(async () => [])
    const rollbackMemPersonaVersion = vi.fn(async () => ({ versionId: 'gv_1', proposalId: 'gp_1', targetRelPath: 'SOUL.md', createdAt: '', backupFilePath: '' }))
    const runDreaming = vi.fn(async () => ({ ok: true }))
    const previewHistoricalSessions = vi.fn(async () => ({ agentId: 'default', sessionIds: [], sessionCount: 0, totalTurns: 0, estimatedInputTokens: 0, items: [], nextCursor: null, hasMore: false }))
    const consolidateHistoricalSessions = vi.fn(async () => ({ ok: true }))
    const readDiagnosticTraces = vi.fn(async () => [])
    const exportBundle = vi.fn(async () => ({ exportedFiles: ['agents/default/CORE.md'], destinationDir: '/tmp/out' }))
    const importBundle = vi.fn(async (opts: { readonly sourceAgentId?: string }) => {
      if (!opts.sourceAgentId) {
        const err = Object.assign(new Error('Ambiguous bundle'), {
          code: 'APSIS_MEMORY_AMBIGUOUS_BUNDLE_AGENT',
          statusCode: 400,
          availableSlugs: ['nova', 'atlas'],
        })
        throw err
      }
      return { importedFiles: ['agents/default/CORE.md'], snapshotDir: null, modeUsed: 'merge' as const }
    })
    const clearLastError = vi.fn(async () => ({ cleared: true }))

    const memClient: ApsisMemoryClientLike = {
      store: createTestObservable<ApsisMemorySnapshotLike | null>({ enabled: true }),
      listMemoryItems,
      searchMemory,
      rememberItem,
      updateMemoryItem,
      forgetItem,
      listMemoryFiles,
      readMemoryFile,
      listTombstones,
      listGrowthProposals,
      reviewGrowthProposal,
      listPersonaVersions: listMemPersonaVersions,
      rollbackPersonaVersion: rollbackMemPersonaVersion,
      runDreaming,
      previewHistoricalSessions,
      consolidateHistoricalSessions,
      readDiagnosticTraces,
      exportBundle,
      importBundle,
      clearLastError,
    }

    const invokeAgentAction = vi.fn(async () => [{ agentId: 'default', displayName: 'Default' }])
    const getProfile = vi.fn(async () => ({ profile: { agentId: 'default', displayName: 'Default' }, personaContent: '# SOUL' }))
    const createProfile = vi.fn(async () => ({ agentId: 'nova', displayName: 'Nova' }))
    const updateProfile = vi.fn(async () => ({ agentId: 'default', displayName: 'Updated' }))
    const deleteProfile = vi.fn(async () => ({ deletedAgentId: 'nova', activeAgentId: 'default' }))
    const setActiveAgent = vi.fn(async () => ({ activeAgentId: 'nova' }))
    const uploadAvatar = vi.fn(async () => ({ avatar: '/api/apsis/agents/avatars/default/a.png', profile: { agentId: 'default', displayName: 'Default' } }))
    const listUserPersonas = vi.fn(async () => ({
      activeUserPersonaId: 'architect',
      userPersonas: [{ personaId: 'architect', displayName: 'Architect', bio: 'Systems' }],
    }))
    const createUserPersona = vi.fn(async () => ({ personaId: 'reader', displayName: 'Reader', bio: '' }))
    const updateUserPersona = vi.fn(async () => ({ personaId: 'reader', displayName: 'Night Reader', bio: 'Updated' }))
    const deleteUserPersona = vi.fn(async () => ({ deletedPersonaId: 'reader', activeUserPersonaId: null }))
    const setActiveUserPersona = vi.fn(async () => ({ activeUserPersonaId: 'architect' }))
    const uploadUserAvatar = vi.fn(async () => ({
      avatar: '/api/apsis/agents/user-avatars/architect/a.png',
      persona: { personaId: 'architect', displayName: 'Architect', bio: 'Systems', avatar: '/api/apsis/agents/user-avatars/architect/a.png' },
    }))
    const writeManagedPersona = vi.fn(async () => ({ agentId: 'default', content: '# New', source: { kind: 'managed' as const }, status: { state: 'ready' as const, targetFilePath: 'SOUL.md', charCount: 5 } }))
    const linkExternalPersona = vi.fn(async () => ({ agentId: 'default', content: '# Ext', source: { kind: 'external' as const, filePath: '/x.md' }, status: { state: 'ready' as const, targetFilePath: '/x.md', charCount: 5 } }))
    const unlinkExternalPersona = vi.fn(async () => ({ agentId: 'default', content: '# Ext', source: { kind: 'managed' as const }, status: { state: 'ready' as const, targetFilePath: 'SOUL.md', charCount: 5 } }))
    const refreshExternalPersona = vi.fn(async () => ({ agentId: 'default', content: '# Ext', source: { kind: 'external' as const, filePath: '/x.md' }, status: { state: 'ready' as const, targetFilePath: '/x.md', charCount: 5 } }))
    const listPersonaVersions = vi.fn(async () => [])
    const getPersonaVersion = vi.fn(async () => ({ version: { versionId: 'v-1', agentId: 'default', createdAt: 1, reason: 'manual_edit' as const, charCount: 5, preview: '# Old' }, content: '# Old' }))
    const rollbackPersonaVersion = vi.fn(async () => ({ version: { versionId: 'v-1', agentId: 'default', createdAt: 1, reason: 'manual_edit' as const, charCount: 5, preview: '# Old' }, persona: { agentId: 'default', content: '# Old', source: { kind: 'managed' as const }, status: { state: 'ready' as const, targetFilePath: 'SOUL.md', charCount: 5 } } }))
    const listCustomBundleBackups = vi.fn(async () => [])
    const backupCustomBundle = vi.fn(async () => ({ backupId: 'b1', bundleId: 'custom-1', bundleDir: 'd', existedBefore: true, createdAt: '' }))
    const rollbackCustomBundle = vi.fn(async () => ({ backupId: 'b1', bundleId: 'custom-1', bundleDir: 'd', existedBefore: true, createdAt: '' }))

    const agentClient: ApsisAgentProfileClientLike = {
      store: createTestObservable<ApsisAgentProfileSnapshotLike | null>({
        defaultAgentId: 'default',
        activeAgentId: 'default',
        profiles: [],
        activeUserPersonaId: 'architect',
        userPersonas: [{ personaId: 'architect', displayName: 'Architect', bio: 'Systems' }],
      }),
      invokeAction: invokeAgentAction,
      getProfile,
      createProfile,
      updateProfile,
      deleteProfile,
      setActiveAgent,
      uploadAvatar,
      listUserPersonas,
      createUserPersona,
      updateUserPersona,
      deleteUserPersona,
      setActiveUserPersona,
      uploadUserAvatar,
      writeManagedPersona,
      linkExternalPersona,
      unlinkExternalPersona,
      refreshExternalPersona,
      listPersonaVersions,
      getPersonaVersion,
      rollbackPersonaVersion,
      listCustomBundleBackups,
      backupCustomBundle,
      rollbackCustomBundle,
    }

    const externalLocale = createTestObservable({ active: 'zh-CN' })
    const adapter = createLiveMemoryPageAdapter(
      {
        get(name) {
          if (name === 'apsisMemoryClient') return memClient
          if (name === 'apsisAgentProfileClient') return agentClient
          return undefined
        },
      },
      { localeObservable: externalLocale },
    )

    expect(adapter.locale.getSnapshot()).toBe('zh')
    externalLocale.set({ active: 'en-US' })
    expect(adapter.locale.getSnapshot()).toBe('en')
    expect(adapter.state.getSnapshot().activeUserPersonaId).toBe('architect')
    expect(adapter.state.getSnapshot().userPersonas).toHaveLength(1)

    await adapter.memory.listItems({ agentId: 'default' })
    await adapter.memory.search({ query: 'ts', bypassGreetingShortCircuit: true })
    await adapter.memory.rememberItem({ text: 'note', pinned: true })
    await adapter.memory.updateItem({ itemId: 'm_1', text: 'updated' })
    await adapter.memory.forgetItem('m_1', { reason: 'done' })
    await adapter.memory.listFiles('default')
    await adapter.memory.readFile('agents/default/CORE.md', 'default')
    await adapter.memory.listTombstones({ agentId: 'default' })
    await adapter.memory.listGrowthProposals({ agentId: 'default', status: 'pending' })
    await adapter.memory.reviewGrowthProposal('gp_1', { decision: 'accept' })
    await adapter.memory.listGrowthPersonaVersions('default')
    await adapter.memory.rollbackGrowthPersonaVersion('gv_1', 'default')
    await adapter.memory.runDreaming('default')
    await adapter.memory.previewHistoricalSessions({ agentId: 'default', limit: 10 })
    await adapter.memory.consolidateHistoricalSessions({ agentId: 'default', sessionIds: ['s1'] })
    await adapter.memory.readDiagnosticTraces({ kind: 'recall', limit: 20 })
    await adapter.memory.exportBundle({ agentId: 'default', destinationDir: '/tmp/out', overwrite: true })
    // importBundle preserves availableSlugs on thrown ambiguous-bundle error
    await expect(
      adapter.memory.importBundle({ agentId: 'default', sourceBundleDir: '/tmp/in' }),
    ).rejects.toSatisfy((err: unknown) => {
      const slugs = extractAmbiguousBundleSlugs(err)
      return Array.isArray(slugs) && slugs.join(',') === 'nova,atlas'
    })
    await adapter.memory.importBundle({
      agentId: 'default',
      sourceBundleDir: '/tmp/in',
      sourceAgentId: 'nova',
    })
    await adapter.memory.clearLastError()

    expect(listMemoryItems).toHaveBeenCalledTimes(1)
    expect(searchMemory).toHaveBeenCalledTimes(1)
    expect(rememberItem).toHaveBeenCalledTimes(1)
    expect(updateMemoryItem).toHaveBeenCalledTimes(1)
    expect(forgetItem).toHaveBeenCalledTimes(1)
    expect(listMemoryFiles).toHaveBeenCalledTimes(1)
    expect(readMemoryFile).toHaveBeenCalledTimes(1)
    expect(listTombstones).toHaveBeenCalledTimes(1)
    expect(listGrowthProposals).toHaveBeenCalledTimes(1)
    expect(reviewGrowthProposal).toHaveBeenCalledTimes(1)
    expect(listMemPersonaVersions).toHaveBeenCalledTimes(1)
    expect(rollbackMemPersonaVersion).toHaveBeenCalledTimes(1)
    expect(runDreaming).toHaveBeenCalledTimes(1)
    expect(previewHistoricalSessions).toHaveBeenCalledTimes(1)
    expect(consolidateHistoricalSessions).toHaveBeenCalledTimes(1)
    expect(readDiagnosticTraces).toHaveBeenCalledTimes(1)
    expect(exportBundle).toHaveBeenCalledTimes(1)
    expect(importBundle).toHaveBeenCalledTimes(2)
    expect(clearLastError).toHaveBeenCalledTimes(1)

    await adapter.profiles.listProfiles()
    await adapter.profiles.getProfile('default', { includePersonaContent: true })
    await adapter.profiles.createProfile({ agentId: 'nova', displayName: 'Nova' })
    await adapter.profiles.updateProfile('default', { displayName: 'Updated' })
    await adapter.profiles.deleteProfile('nova')
    await adapter.profiles.setActiveAgent('nova')
    await adapter.profiles.uploadAvatar({ agentId: 'default', mimeType: 'image/png', dataBase64: 'AAAA' })
    await adapter.profiles.listUserPersonas()
    await adapter.profiles.createUserPersona({ displayName: 'Reader' })
    await adapter.profiles.updateUserPersona('reader', { displayName: 'Night Reader', bio: 'Updated' })
    await adapter.profiles.setActiveUserPersona('architect')
    await adapter.profiles.uploadUserAvatar({ personaId: 'architect', mimeType: 'image/png', dataBase64: 'AAAA' })
    await adapter.profiles.deleteUserPersona('reader')
    await adapter.profiles.writeManagedPersona('default', '# New')
    await adapter.profiles.linkExternalPersona('default', '/x.md')
    await adapter.profiles.unlinkExternalPersona('default', true)
    await adapter.profiles.refreshExternalPersona('default')
    await adapter.profiles.listPersonaVersions('default')
    await adapter.profiles.getPersonaVersion('default', 'v-1')
    await adapter.profiles.rollbackPersonaVersion('default', 'v-1')
    await adapter.profiles.listCustomBundleBackups()
    await adapter.profiles.backupCustomBundle('custom-1', 'snap')
    await adapter.profiles.rollbackCustomBundle('b1')

    expect(invokeAgentAction).toHaveBeenCalledWith({ action: 'list_profiles' }, { skipRefresh: true })
    expect(getProfile).toHaveBeenCalledTimes(1)
    expect(createProfile).toHaveBeenCalledTimes(1)
    expect(updateProfile).toHaveBeenCalledTimes(1)
    expect(deleteProfile).toHaveBeenCalledTimes(1)
    expect(setActiveAgent).toHaveBeenCalledTimes(1)
    expect(uploadAvatar).toHaveBeenCalledTimes(1)
    expect(listUserPersonas).toHaveBeenCalledTimes(1)
    expect(createUserPersona).toHaveBeenCalledTimes(1)
    expect(updateUserPersona).toHaveBeenCalledTimes(1)
    expect(setActiveUserPersona).toHaveBeenCalledTimes(1)
    expect(uploadUserAvatar).toHaveBeenCalledTimes(1)
    expect(deleteUserPersona).toHaveBeenCalledTimes(1)
    expect(writeManagedPersona).toHaveBeenCalledTimes(1)
    expect(linkExternalPersona).toHaveBeenCalledTimes(1)
    expect(unlinkExternalPersona).toHaveBeenCalledTimes(1)
    expect(refreshExternalPersona).toHaveBeenCalledTimes(1)
    expect(listPersonaVersions).toHaveBeenCalledTimes(1)
    expect(getPersonaVersion).toHaveBeenCalledTimes(1)
    expect(rollbackPersonaVersion).toHaveBeenCalledTimes(1)
    expect(listCustomBundleBackups).toHaveBeenCalledTimes(1)
    expect(backupCustomBundle).toHaveBeenCalledTimes(1)
    expect(rollbackCustomBundle).toHaveBeenCalledTimes(1)

    adapter.dispose()
    expect(externalLocale.listenerCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 5. Interactive Mock Memory Page Adapter (Showcase & E2E verification)
// ---------------------------------------------------------------------------

describe('createMockMemoryPageAdapter', () => {
  it('supports all scenarios with neutral demo data (default, nova, atlas) and AGENTS.md overlap warning', async () => {
    const scenarios: readonly MockMemoryPageScenario[] = [
      'default',
      'disabled',
      'dreaming',
      'empty',
      'error',
    ]

    for (const scenario of scenarios) {
      const adapter = createMockMemoryPageAdapter({ scenario })
      const snap = adapter.state.getSnapshot()
      if (scenario === 'disabled') {
        expect(snap.memoryEnabled).toBe(false)
        expect(snap.memorySnapshot?.enabled).toBe(false)
      } else if (scenario === 'dreaming') {
        expect(snap.memorySnapshot?.agents?.default?.dreaming?.state).toBe('running')
        expect(snap.memorySnapshot?.agents?.default?.dreaming?.progress?.total).toBe(5)
      } else if (scenario === 'empty') {
        expect(snap.profiles).toHaveLength(1)
      } else if (scenario === 'error') {
        expect(snap.lastMemoryError).not.toBeNull()
      }
      adapter.dispose()
    }

    const adapter = createMockMemoryPageAdapter({ initialLocale: 'en' })
    expect(adapter.locale.getSnapshot()).toBe('en')
    const state = adapter.state.getSnapshot()
    expect(state.profiles.map(p => p.agentId)).toEqual(['default', 'nova', 'atlas'])

    // Verify atlas has cached_fallback + AGENTS.md overlap warning
    const atlas = state.profiles.find(p => p.agentId === 'atlas')!
    expect(normalizePersonaStatus(atlas.personaStatus, atlas.personaSource).state).toBe(
      'cached_fallback',
    )
    expect(hasAgentsMdOverlapWarning(atlas.personaStatus)).toBe(true)

    // Verify default has 3 .soul-history versions & conflict file
    const soulVersions = await adapter.profiles.listPersonaVersions('default')
    expect(soulVersions).toHaveLength(3)
    expect(state.memorySnapshot?.conflictFiles).toHaveLength(1)

    // Verify zero personal names leaked into mock data
    const serialized = JSON.stringify(state)
    expect(serialized).not.toMatch(/洛洛|Liora|澄澄|Clair|团子/i)

    adapter.dispose()
  })

  it('supports full interactive memory CRUD, CAS conflict, tombstone blocking, files, and disabled write guard', async () => {
    const adapter = createMockMemoryPageAdapter()

    // Browse & filter
    const activeItems = await adapter.memory.listItems({ agentId: 'default' })
    expect(activeItems.items.length).toBeGreaterThanOrEqual(4)
    expect(activeItems.items[0]?.pinned).toBe(true)

    const withInvalidated = await adapter.memory.listItems({
      agentId: 'default',
      includeInvalidated: true,
      includeArchived: true,
    })
    expect(withInvalidated.total).toBeGreaterThan(activeItems.total)

    const sharedList = await adapter.memory.listItems({ scope: 'shared' })
    expect(sharedList.items.length).toBeGreaterThanOrEqual(3)

    // Search including greeting short-circuit bypass
    const searchRes = await adapter.memory.search({
      agentId: 'default',
      query: 'Vitest',
      includeShared: true,
      bypassGreetingShortCircuit: true,
    })
    expect(searchRes.hits.length).toBeGreaterThanOrEqual(2)
    const greetingShort = await adapter.memory.search({
      agentId: 'default',
      query: 'hello',
      bypassGreetingShortCircuit: false,
    })
    expect(greetingShort.shortCircuitedGreeting).toBe(true)

    // Remember new item with secret scrubbing + pin
    const remembered = await adapter.memory.rememberItem({
      agentId: 'default',
      category: 'facts_and_prefs',
      text: 'Prefers automated release checks using key sk-1234567890abcdef',
      pinned: true,
    })
    expect(remembered.saved).toBe(true)
    expect(remembered.redactedSecrets).toBe(1)
    expect(remembered.itemId).toBeTruthy()

    // Edit with valid mtime succeeds; edit with stale expectedFileMtimeMs raises CAS conflict
    const refreshedList = await adapter.memory.listItems({ agentId: 'default' })
    const created = refreshedList.items.find(i => i.itemId === remembered.itemId)!
    expect(created.text).toContain('[REDACTED]')

    await expect(
      adapter.memory.updateItem({
        itemId: created.itemId,
        agentId: 'default',
        text: 'Stale write attempt',
        expectedFileMtimeMs: created.fileMtimeMs - 9999,
      }),
    ).rejects.toSatisfy((err: unknown) => isMemoryCasConflictError(err))

    const updated = await adapter.memory.updateItem({
      itemId: created.itemId,
      agentId: 'default',
      text: 'Prefers automated release checks on every pull request.',
      expectedFileMtimeMs: created.fileMtimeMs,
      pinned: false,
    })
    expect(updated.item.pinned).toBe(false)

    // Disable master switch -> writes blocked (409), read & forget still succeed
    await adapter.setMemoryEnabled(false)
    expect(adapter.state.getSnapshot().memoryEnabled).toBe(false)
    await expect(
      adapter.memory.rememberItem({ agentId: 'default', text: 'Should fail while disabled' }),
    ).rejects.toSatisfy((err: unknown) => isMemoryDisabledError(err))

    const forgotten = await adapter.memory.forgetItem(created.itemId, {
      agentId: 'default',
      reason: 'Superseded by CI policy',
    })
    expect(forgotten.found).toBe(true)
    expect(forgotten.tombstoneId).toBeTruthy()

    // Re-enable -> trying to re-remember tombstoned content is blocked by tombstone
    await adapter.setMemoryEnabled(true)
    const blocked = await adapter.memory.rememberItem({
      agentId: 'default',
      text: 'Prefers automated release checks on every pull request.',
    })
    expect(blocked.saved).toBe(false)
    expect(blocked.rejectedReason).toBe('blocked_by_tombstone')

    // List & read files + tombstones
    const files = await adapter.memory.listFiles('default')
    expect(files.files.some(f => f.kind === 'core')).toBe(true)
    expect(files.files.some(f => f.kind === 'conflict')).toBe(true)
    const coreContent = await adapter.memory.readFile('agents/default/CORE.md', 'default')
    expect(coreContent.content).toContain('# CORE Memory')

    const tombstones = await adapter.memory.listTombstones({ agentId: 'default' })
    expect(tombstones.entries.some(t => t.tombstoneId === forgotten.tombstoneId)).toBe(true)

    adapter.dispose()
  })

  it('supports growth evaluation/review/rollback, dreaming transitions, historical pagination, and traces', async () => {
    const adapter = createMockMemoryPageAdapter({ scenario: 'error' })

    // Clear initial error
    expect(adapter.state.getSnapshot().lastMemoryError).not.toBeNull()
    const clearRes = await adapter.memory.clearLastError()
    expect(clearRes.cleared).toBe(true)
    expect(adapter.state.getSnapshot().lastMemoryError).toBeNull()

    // Growth proposals (agent_to_user only): filter, accept & rollback
    const pending = await adapter.memory.listGrowthProposals({
      agentId: 'default',
      status: 'pending',
    })
    expect(pending).toHaveLength(1)

    const accepted = await adapter.memory.reviewGrowthProposal(pending[0]!.id!, {
      agentId: 'default',
      decision: 'accept',
      targetRelPath: 'cognition/self.md',
    })
    expect(accepted.applied).toBe(true)
    expect(accepted.proposal.backupVersionId).toBeTruthy()

    const growthVersions = await adapter.memory.listGrowthPersonaVersions('default')
    expect(growthVersions.length).toBeGreaterThanOrEqual(3)
    await adapter.memory.rollbackGrowthPersonaVersion(accepted.proposal.backupVersionId!, 'default')

    // Dreaming emits running -> idle transition deterministically
    const observedStates: string[] = []
    const unsub = adapter.state.subscribe(() => {
      const s = adapter.state.getSnapshot().memorySnapshot?.agents?.default?.dreaming?.state
      if (s) observedStates.push(s)
    })
    await adapter.memory.runDreaming('default')
    unsub()
    expect(observedStates).toContain('running')
    expect(observedStates[observedStates.length - 1]).toBe('idle')

    // Paginated historical sessions preview & selective consolidation
    const page1 = await adapter.memory.previewHistoricalSessions({ agentId: 'default', limit: 3 })
    expect(page1.items).toHaveLength(3)
    expect(page1.hasMore).toBe(true)
    expect(page1.nextCursor).toBe('3')

    const page2 = await adapter.memory.previewHistoricalSessions({
      agentId: 'default',
      cursor: page1.nextCursor!,
      limit: 3,
    })
    expect(page2.items).toHaveLength(3)
    expect(page2.hasMore).toBe(true)

    await adapter.memory.consolidateHistoricalSessions({
      agentId: 'default',
      sessionIds: [page1.items[0]!.sessionId, page1.items[1]!.sessionId],
    })
    const afterConsolidate = await adapter.memory.previewHistoricalSessions({ agentId: 'default' })
    expect(afterConsolidate.sessionCount).toBe(page1.sessionCount - 2)

    const traces = await adapter.memory.readDiagnosticTraces({ agentId: 'default', kind: 'dreaming' })
    expect(traces.length).toBeGreaterThanOrEqual(2)

    adapter.dispose()
  })

  it('supports full agent profile lifecycle, avatar upload, dual-track persona history/rollback, and bundle backups', async () => {
    const adapter = createMockMemoryPageAdapter()

    // Create new profile without explicit accentColor -> defaults to calm nord-ice #88C0D0
    const created = await adapter.profiles.createProfile({
      agentId: 'scout',
      displayName: 'Scout',
      homeGreeting: 'Ready to inspect logs.',
      defaultMode: 'chat',
      initialPersonaContent: '# Scout v1',
    })
    expect(created.agentId).toBe('scout')
    expect(created.accentColor).toBe('#88C0D0')
    expect(created.homeGreeting).toBe('Ready to inspect logs.')
    expect(adapter.state.getSnapshot().profiles.find(p => p.agentId === 'default')?.accentColor).toBe(
      '#88C0D0',
    )

    // Update profile + upload avatar + clear avatar
    const updated = await adapter.profiles.updateProfile('scout', {
      displayName: 'Scout Prime',
      accentColor: '#88c0d0',
      homeGreeting: null,
    })
    expect(updated.displayName).toBe('Scout Prime')
    expect(updated.accentColor).toBe('#88C0D0')
    expect(updated.homeGreeting).toBeUndefined()

    const avatarB64 = makeBase64OfByteLength(2048)
    const uploaded = await adapter.profiles.uploadAvatar({
      agentId: 'scout',
      mimeType: 'image/png',
      dataBase64: avatarB64,
    })
    expect(uploaded.avatar).toMatch(/^data:image\/png;base64,/)
    expect(adapter.state.getSnapshot().profiles.find(p => p.agentId === 'scout')?.avatar).toBe(
      uploaded.avatar,
    )

    // Managed SOUL.md write + version history + rollback
    await adapter.profiles.writeManagedPersona('scout', '# Scout v2 — updated')
    const versions = await adapter.profiles.listPersonaVersions('scout')
    expect(versions).toHaveLength(1)
    const detail = await adapter.profiles.getPersonaVersion('scout', versions[0]!.versionId)
    expect(detail.content).toBe('# Scout v1')
    const rolled = await adapter.profiles.rollbackPersonaVersion('scout', versions[0]!.versionId)
    expect(rolled.persona.content).toBe('# Scout v1')

    // Link external persona -> refresh -> unlink with copy
    await adapter.profiles.updateProfile('scout', { defaultWorkspace: '/workspace/demo-repo' })
    const linked = await adapter.profiles.linkExternalPersona('scout', '/workspace/demo-repo/AGENTS.md')
    expect(linked.source.kind).toBe('external')
    expect(hasAgentsMdOverlapWarning(linked.status)).toBe(true)

    const refreshed = await adapter.profiles.refreshExternalPersona('scout')
    expect(refreshed.status.state).toBe('ready')

    const unlinked = await adapter.profiles.unlinkExternalPersona('scout', true)
    expect(unlinked.source.kind).toBe('managed')
    expect(unlinked.content.length).toBeGreaterThan(0)

    // Custom bundle backup & rollback
    const backup = await adapter.profiles.backupCustomBundle('code-reviewer', 'Before test')
    expect(adapter.state.getSnapshot().customBundleBackups[0]?.backupId).toBe(backup.backupId)
    const restoredBackup = await adapter.profiles.rollbackCustomBundle(backup.backupId)
    expect(restoredBackup.backupId).toBe(backup.backupId)

    // Set active agent & delete protection on default
    await adapter.profiles.setActiveAgent('scout')
    expect(adapter.state.getSnapshot().activeAgentId).toBe('scout')
    await expect(adapter.profiles.deleteProfile('default')).rejects.toThrow(/cannot be deleted/i)

    const deleted = await adapter.profiles.deleteProfile('scout')
    expect(deleted).toEqual({
      deletedAgentId: 'scout',
      activeAgentId: 'default',
      memoryPurged: false,
      agentDirRemoved: false,
    })
    expect(adapter.state.getSnapshot().activeAgentId).toBe('default')
    // Retained memory moves into Idle Memories and can be restored or purged cleanly
    expect(adapter.state.getSnapshot().orphanAgents.map(o => o.agentId)).toContain('scout')
    const restored = await adapter.profiles.restoreOrphanAgent('scout')
    expect(restored.profile.agentId).toBe('scout')
    expect(adapter.state.getSnapshot().orphanAgents.map(o => o.agentId)).not.toContain('scout')

    const purged = await adapter.profiles.deleteProfile('scout', { purgeMemory: true })
    expect(purged).toEqual({
      deletedAgentId: 'scout',
      activeAgentId: 'default',
      memoryPurged: true,
      agentDirRemoved: true,
    })
    expect(adapter.state.getSnapshot().orphanAgents.map(o => o.agentId)).not.toContain('scout')

    adapter.dispose()
  })

  it('[P2-07 & P2-08] handles late-registered remote.session/configForms rebind and unwraps live listProfiles envelope', async () => {
    const serviceListeners = new Set<(serviceName?: unknown) => void>()
    let remoteSession:
      | {
          modelCatalog: () => Promise<{
            ok: true
            value: {
              groups: readonly {
                id: string
                name: string
                models: readonly { id: string; name: string }[]
              }[]
            }
          }>
        }
      | undefined
    let configForms:
      | {
          get: (id: string) => {
            getSnapshot: () => { status: 'ready'; value: Record<string, unknown>; writable: boolean }
            subscribe: (fn: () => void) => () => void
            set: (field: string, value: unknown) => Promise<boolean>
          }
        }
      | undefined

    const invokeProfileAction = vi.fn(async (req: Readonly<Record<string, unknown>>) => {
      if (req.action === 'list_profiles') {
        return {
          activeAgentId: 'default',
          defaultAgentId: 'default',
          profiles: [
            { agentId: 'default', displayName: 'Default Assistant' },
            { agentId: 'nova', displayName: 'Nova' },
          ],
        }
      }
      return null
    })

    const agentClient: ApsisAgentProfileClientLike = {
      store: createTestObservable<ApsisAgentProfileSnapshotLike | null>({
        revision: 1,
        defaultAgentId: 'default',
        activeAgentId: 'default',
        profiles: [{ agentId: 'default', displayName: 'Default Assistant' }],
      }),
      invokeAction: invokeProfileAction as ApsisAgentProfileClientLike['invokeAction'],
    }

    const adapter = createLiveMemoryPageAdapter({
      get(name: string) {
        if (name === 'apsisAgentProfileClient') return agentClient
        if (name === 'remote.session') return remoteSession
        if (name === 'configForms') return configForms
        return undefined
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'internal/service') {
          const fn = (svc?: unknown) => listener(svc)
          serviceListeners.add(fn)
          return () => {
            serviceListeners.delete(fn)
          }
        }
        return () => {}
      },
    })

    // Before remote.session is registered, loadModelCatalog does NOT lock status as 'ready'
    const initialGroups = await adapter.loadModelCatalog()
    expect(initialGroups).toEqual([])
    expect(adapter.state.getSnapshot().modelCatalogStatus).toBe('idle')
    expect(adapter.state.getSnapshot().memoryEnabledWritable).toBe(false)

    // Register remote.session & configForms AFTER initial load and trigger Cordis internal/service
    const modelCatalogSpy = vi.fn(async () => ({
      ok: true as const,
      value: {
        groups: [
          {
            id: 'openai',
            name: 'OpenAI',
            models: [{ id: 'gpt-5', name: 'GPT-5' }],
          },
        ],
      },
    }))
    remoteSession = { modelCatalog: modelCatalogSpy }
    const memFormObs = createTestObservable({
      status: 'ready' as const,
      value: { enabled: true } as Record<string, unknown>,
      writable: true,
    })
    configForms = {
      get: () => ({
        getSnapshot: memFormObs.getSnapshot,
        subscribe: memFormObs.subscribe,
        set: async () => true,
      }),
    }

    for (const fn of serviceListeners) fn('remote.session')
    for (const fn of serviceListeners) fn('configForms')

    const reloadedGroups = await adapter.loadModelCatalog()
    expect(reloadedGroups).toHaveLength(1)
    expect(reloadedGroups[0]?.id).toBe('openai')
    expect(adapter.state.getSnapshot().modelCatalogStatus).toBe('ready')
    expect(adapter.state.getSnapshot().memoryEnabledWritable).toBe(true)

    // Removing remote.session invalidates cached catalog cleanly
    remoteSession = undefined
    for (const fn of serviceListeners) fn('remote.session')
    expect(adapter.state.getSnapshot().modelCatalogGroups).toEqual([])
    expect(adapter.state.getSnapshot().modelCatalogStatus).toBe('idle')

    // [P2-08] live profiles.listProfiles() unwraps { activeAgentId, defaultAgentId, profiles } -> array
    const listed = await adapter.profiles.listProfiles()
    expect(Array.isArray(listed)).toBe(true)
    expect(listed).toHaveLength(2)
    expect(listed[1]?.agentId).toBe('nova')

    adapter.dispose()
  })

  it('[Wire Contract & V5] mock adapter uses ~/.apsis paths, enforces expectedFileSha256 CAS, and scopes forgetItem', async () => {
    const adapter = createMockMemoryPageAdapter()
    const snap = adapter.state.getSnapshot().memorySnapshot
    expect(snap?.memoryRootDir).toBe('~/.apsis/memory')
    expect(snap?.externalIndexDir).toBe('~/.apsis/cache/memory-index')

    const agentList = await adapter.memory.listItems({ agentId: 'default' })
    const sharedList = await adapter.memory.listItems({ scope: 'shared' })
    const agentItem = agentList.items[0]!
    const sharedItem = sharedList.items[0]!

    expect(agentItem.fileSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(sharedItem.fileSha256).toMatch(/^[0-9a-f]{64}$/)

    // Stale expectedFileSha256 rejects with CAS conflict even when expectedFileMtimeMs matches
    await expect(
      adapter.memory.updateItem({
        itemId: agentItem.itemId,
        agentId: 'default',
        text: 'Should fail on hash mismatch',
        expectedFileMtimeMs: agentItem.fileMtimeMs,
        expectedFileSha256: '0'.repeat(64),
      }),
    ).rejects.toSatisfy((err: unknown) => isMemoryCasConflictError(err))

    // Matching expectedFileSha256 succeeds and advances fileSha256
    const updated = await adapter.memory.updateItem({
      itemId: agentItem.itemId,
      agentId: 'default',
      text: `${agentItem.text} (verified)`,
      expectedFileSha256: agentItem.fileSha256,
    })
    expect(updated.item.fileSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(updated.item.fileSha256).not.toBe(agentItem.fileSha256)

    // Scoped forgetItem never crosses between agent and shared partitions
    const wrongSharedForget = await adapter.memory.forgetItem(agentItem.itemId, {
      scope: 'shared',
    })
    expect(wrongSharedForget.found).toBe(false)

    const wrongAgentForget = await adapter.memory.forgetItem(sharedItem.itemId, {
      scope: 'agent',
      agentId: 'default',
    })
    expect(wrongAgentForget.found).toBe(false)

    const rightSharedForget = await adapter.memory.forgetItem(sharedItem.itemId, {
      scope: 'shared',
      reason: 'Outdated shared note',
    })
    expect(rightSharedForget.found).toBe(true)
    expect(rightSharedForget.agentId).toBe('shared')

    adapter.dispose()
  })

  it('supports user personas CRUD/default/avatar and memory bundle export/import with ambiguous-slug recovery in mock adapter', async () => {
    const adapter = createMockMemoryPageAdapter()

    // Seeded neutral user personas
    expect(adapter.state.getSnapshot().userPersonas.map(p => p.personaId)).toEqual([
      'architect',
      'night-reader',
    ])
    expect(adapter.state.getSnapshot().activeUserPersonaId).toBe('architect')

    // Create with auto-generated slug, update, upload avatar, set default, clear default, delete
    const created = await adapter.profiles.createUserPersona({
      displayName: 'Field Researcher',
      bio: 'Collects reproducible benchmarks.',
    })
    expect(created.personaId).toBe('field-researcher')

    const uploaded = await adapter.profiles.uploadUserAvatar({
      personaId: created.personaId,
      mimeType: 'image/webp',
      dataBase64: makeBase64OfByteLength(1024),
    })
    expect(uploaded.avatar).toMatch(/^data:image\/webp;base64,/)

    const updated = await adapter.profiles.updateUserPersona(created.personaId, {
      displayName: 'Lead Researcher',
      avatar: null,
    })
    expect(updated.displayName).toBe('Lead Researcher')
    expect(updated.avatar).toBeUndefined()

    await adapter.profiles.setActiveUserPersona(created.personaId)
    expect(adapter.state.getSnapshot().activeUserPersonaId).toBe(created.personaId)

    // Deleting active persona clears activeUserPersonaId back to null
    const deleted = await adapter.profiles.deleteUserPersona(created.personaId)
    expect(deleted).toEqual({ deletedPersonaId: created.personaId, activeUserPersonaId: null })
    expect(adapter.state.getSnapshot().activeUserPersonaId).toBeNull()

    // Bundle export -> conflict without overwrite -> overwrite succeeds
    const exported = await adapter.memory.exportBundle({
      agentId: 'default',
      destinationDir: '/backups/apsis-mem',
    })
    expect(exported.destinationDir).toBe('/backups/apsis-mem')
    expect(exported.exportedFiles.length).toBeGreaterThan(0)

    await expect(
      adapter.memory.exportBundle({
        agentId: 'default',
        destinationDir: '/backups/apsis-mem',
        overwrite: false,
      }),
    ).rejects.toMatchObject({ code: 'APSIS_MEMORY_EXPORT_TARGET_NOT_EMPTY' })

    const overwritten = await adapter.memory.exportBundle({
      agentId: 'nova',
      destinationDir: '/backups/apsis-mem',
      overwrite: true,
    })
    expect(overwritten.exportedFiles.length).toBeGreaterThan(0)

    // Bundle import: merge, replace (with snapshotDir), ambiguous availableSlugs recovery
    const merged = await adapter.memory.importBundle({
      agentId: 'default',
      sourceBundleDir: '/backups/apsis-mem',
      mode: 'merge',
      includeShared: true,
    })
    expect(merged.modeUsed).toBe('merge')
    expect(merged.snapshotDir).toBeNull()
    expect(merged.importedFiles).toContain('shared/facts.md')

    const replaced = await adapter.memory.importBundle({
      agentId: 'default',
      sourceBundleDir: '/backups/apsis-mem',
      mode: 'replace',
    })
    expect(replaced.modeUsed).toBe('replace')
    expect(replaced.snapshotDir).toContain('.snapshots/pre-import-')

    await expect(
      adapter.memory.importBundle({
        agentId: 'default',
        sourceBundleDir: '/backups/ambiguous-pack',
        mode: 'merge',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const slugs = extractAmbiguousBundleSlugs(err)
      return isAmbiguousBundleAgentError(err) && Array.isArray(slugs) && slugs.length >= 2
    })

    const resolvedImport = await adapter.memory.importBundle({
      agentId: 'default',
      sourceBundleDir: '/backups/ambiguous-pack',
      sourceAgentId: 'nova',
      mode: 'merge',
    })
    expect(resolvedImport.importedFiles.length).toBeGreaterThan(0)

    // Disabled memory blocks import while allowing export
    await adapter.setMemoryEnabled(false)
    await expect(
      adapter.memory.importBundle({
        agentId: 'default',
        sourceBundleDir: '/backups/apsis-mem',
      }),
    ).rejects.toSatisfy((err: unknown) => isMemoryDisabledError(err))

    const exportWhileOff = await adapter.memory.exportBundle({
      agentId: 'default',
      destinationDir: '/backups/apsis-mem-offline',
    })
    expect(exportWhileOff.exportedFiles.length).toBeGreaterThan(0)

    adapter.dispose()
  })

  it('UX-7.9: live adapter captures modelCatalog().default and refreshes on all 5 remote.$on events with clean disposal', async () => {
    vi.useFakeTimers()
    try {
      const listeners = new Map<string, Set<() => void>>()
      const unsubCalls: string[] = []
      let catalogCallCount = 0
      const remote = {
        $on(eventName: string, handler: () => void) {
          let set = listeners.get(eventName)
          if (!set) {
            set = new Set()
            listeners.set(eventName, set)
          }
          set.add(handler)
          return () => {
            set!.delete(handler)
            unsubCalls.push(eventName)
          }
        },
        session: {
          modelCatalog: vi.fn(async () => {
            catalogCallCount += 1
            if (catalogCallCount === 1) {
              return {
                ok: true as const,
                value: {
                  default: { provider: 'openai', model: 'gpt-5-mini' },
                  groups: [
                    {
                      id: 'openai',
                      label: 'OpenAI',
                      models: [{ id: 'gpt-5-mini', name: 'GPT-5 Mini' }],
                    },
                  ],
                },
              }
            }
            return {
              ok: true as const,
              value: {
                default: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
                groups: [
                  {
                    id: 'anthropic',
                    label: 'Anthropic',
                    models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
                  },
                ],
              },
            }
          }),
        },
      }

      const adapter = createLiveMemoryPageAdapter({
        get(name) {
          if (name === 'remote') return remote
          return undefined
        },
      })

      await adapter.loadModelCatalog()
      expect(adapter.state.getSnapshot().defaultModel).toEqual({
        provider: 'openai',
        model: 'gpt-5-mini',
      })

      const expectedEvents = [
        'llm/adapters-updated',
        'llm/models-updated',
        'settings/document-updated',
        'credentials/record-updated',
        'credentials/reference-updated',
      ]
      for (const evt of expectedEvents) {
        expect(listeners.get(evt)?.size).toBe(1)
      }

      // Emit all 5 remote.$on events -> each triggers debounced reload and updates defaultModel live
      for (const evt of expectedEvents) {
        const beforeCalls = remote.session.modelCatalog.mock.calls.length
        for (const fn of listeners.get(evt) ?? []) fn()
        await vi.advanceTimersByTimeAsync(200)
        await Promise.resolve()
        expect(remote.session.modelCatalog.mock.calls.length).toBeGreaterThan(beforeCalls)
      }
      expect(adapter.state.getSnapshot().defaultModel).toEqual({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      })

      adapter.dispose()
      for (const evt of expectedEvents) {
        expect(listeners.get(evt)?.size).toBe(0)
      }
      expect(unsubCalls).toEqual(expect.arrayContaining(expectedEvents))
    } finally {
      vi.useRealTimers()
    }
  })
})
