import {
  isLoungeRoomArchived,
  lookupBySessionId,
  normalizeApsisSessionId,
  readApsisClients,
  type ApsisAgentProfileSummaryLike,
  type ApsisGroupAttachmentInputLike,
  type ApsisGroupChatClientLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisGroupCompactResultLike,
  type ApsisGroupEnqueuedRetryResultLike,
  type ApsisGroupMemberInfoLike,
  type ApsisGroupMemoryMode,
  type ApsisGroupRelayLiveStateLike,
  type ApsisGroupRoomStreamEventLike,
  type ApsisGroupRoutingMode,
  type ApsisGroupSessionViewLike,
  type ApsisGroupTimelineAttachmentLike,
  type ApsisGroupTimelineMessageLike,
  type ApsisMemorySnapshotLike,
  type ApsisUserPersonaRecordLike,
  type GroupRelayPhase,
  type HostObservable,
} from '../chat/apsis-stores.js'
import { detectDocumentLocale } from '../i18n.js'
import { AGENT_ACCENT_PRESETS, normalizeHexColor } from '../memory-page/avatar-utils.js'
import {
  isGroupStreamClosedError,
  isRoomRelayActive,
  LOUNGE_ALLOWED_IMAGE_MIMES,
  LOUNGE_MAX_ATTACHMENTS,
  LOUNGE_MAX_FILE_BYTES,
  LOUNGE_MAX_IMAGE_BYTES,
  LOUNGE_MAX_RELAY_HOPS,
  LOUNGE_MIN_MEMBERS,
  LOUNGE_MIN_RELAY_HOPS,
  type LiveLoungeAdapterOptions,
  type LiveLoungeContextLike,
  type LoungeAdapter,
  type LoungeAllowedImageMime,
  type LoungeAttachmentDraft,
  type LoungeAttachmentFileLike,
  type LoungeAttachmentValidationError,
  type LoungeCompactResult,
  type LoungeCreateInput,
  type LoungeLiveDraft,
  type LoungeLocale,
  type LoungeLocaleSource,
  type LoungeMember,
  type LoungeMessage,
  type LoungeMessageAttachment,
  type LoungeMessageSpeaker,
  type LoungeMockScenario,
  type LoungePrepareAttachmentsResult,
  type LoungeRelayState,
  type LoungeRoomSummary,
  type LoungeRoomTimelineState,
  type LoungeRosterUpdateInput,
  type LoungeSendMessageInput,
  type LoungeSnapshot,
  type MockLoungeAdapterOptions,
} from './types.js'

// ---------------------------------------------------------------------------
// Internal Observable Box & Defensive Cordis Helpers
// ---------------------------------------------------------------------------

interface ObservableBox<T> {
  readonly observable: HostObservable<T>
  get(): T
  set(next: T): void
  clear(): void
}

function createBox<T>(initial: T): ObservableBox<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    observable: {
      getSnapshot: () => value,
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    get: () => value,
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) {
        listener()
      }
    },
    clear() {
      listeners.clear()
    },
  }
}

interface LocaleServiceLike {
  getLocale?(): { readonly active: string }
  getSnapshot?(): { readonly active: string }
  setLocale?(id: string): void
  subscribe?(listener: () => void): () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeLocale(raw: unknown): LoungeLocale {
  if (typeof raw === 'string') {
    return raw.trim().toLowerCase().startsWith('en') ? 'en' : 'zh'
  }
  if (isRecord(raw) && typeof raw.active === 'string') {
    return raw.active.trim().toLowerCase().startsWith('en') ? 'en' : 'zh'
  }
  return detectDocumentLocale()
}

function softService<T>(
  ctx: LiveLoungeContextLike | null | undefined,
  serviceName: string,
): T | undefined {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(serviceName)
      if (viaGet !== undefined && viaGet !== null) return viaGet as T
    }
  } catch {
    // Ignore missing optional Cordis services.
  }
  try {
    const rec = ctx as unknown as Record<string, unknown>
    const direct = rec[serviceName]
    if (direct !== undefined && direct !== null) return direct as T
  } catch {
    // Cordis 4 proxies throw when accessing uninjected properties directly.
  }
  return undefined
}

function attachLocaleMirror(
  source: LoungeLocaleSource,
  box: ObservableBox<LoungeLocale>,
  isDisposed: () => boolean,
): () => void {
  const sync = (): void => {
    if (isDisposed()) return
    box.set(normalizeLocale(source.getSnapshot()))
  }
  sync()
  return source.subscribe(sync)
}

function fallbackAccentForAgent(agentId: string): string {
  let hash = 0
  for (let i = 0; i < agentId.length; i += 1) {
    hash = (hash * 31 + agentId.charCodeAt(i)) >>> 0
  }
  const preset = AGENT_ACCENT_PRESETS[hash % AGENT_ACCENT_PRESETS.length] ?? AGENT_ACCENT_PRESETS[0]
  return preset!.hex
}

function clampRelayHops(raw: number | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(LOUNGE_MIN_RELAY_HOPS, Math.min(LOUNGE_MAX_RELAY_HOPS, Math.floor(raw)))
}

function parseTimestampMs(raw: string | number | undefined, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function normalizePhase(
  relay: ApsisGroupRelayLiveStateLike | null | undefined,
): GroupRelayPhase {
  const explicit = relay?.phase
  if (
    explicit === 'idle' ||
    explicit === 'recalling' ||
    explicit === 'thinking' ||
    explicit === 'speaking' ||
    explicit === 'compacting'
  ) {
    return explicit
  }
  if (relay?.activeAttemptId) return 'speaking'
  if (relay?.thinkingAgentId) return 'thinking'
  return 'idle'
}

function normalizeRoutingMode(
  raw: unknown,
  fallback: ApsisGroupRoutingMode = 'mention_and_judge',
): ApsisGroupRoutingMode {
  if (raw === 'mention_and_judge' || raw === 'mention_only' || raw === 'round_robin') {
    return raw
  }
  return fallback
}

function normalizeMemoryMode(raw: unknown): ApsisGroupMemoryMode {
  return raw === 'incognito' ? 'incognito' : 'readonly'
}

// ---------------------------------------------------------------------------
// Attachment Encoding & Validation Helpers (Client-Side Preflight)
// ---------------------------------------------------------------------------

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|svgz?|gif|bmp|ico|avif|heic|tiff?)$/i
const ALLOWED_IMAGE_MIME_SET = new Set<string>(LOUNGE_ALLOWED_IMAGE_MIMES)

let attachmentIdCounter = 0

function nextAttachmentDraftId(): string {
  attachmentIdCounter += 1
  return `att-${String(Date.now())}-${String(attachmentIdCounter)}`
}

/**
 * Encodes raw bytes to Base64 without stack overflow on multi-megabyte payloads.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  if (typeof btoa === 'function') {
    const chunkSize = 0x8000
    const parts: string[] = []
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
      let binary = ''
      for (let j = 0; j < slice.length; j += 1) {
        binary += String.fromCharCode(slice[j]!)
      }
      parts.push(binary)
    }
    return btoa(parts.join(''))
  }
  const maybeBuffer = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer
  if (maybeBuffer) {
    return maybeBuffer.from(bytes).toString('base64')
  }
  throw new Error('Base64 encoding API is unavailable in this environment')
}

/**
 * Sniffs PNG, JPEG, or WebP magic bytes strictly (rejecting SVG, GIF, HTML, or disguised files).
 */
export function detectAllowedImageMagicMime(bytes: Uint8Array): LoungeAllowedImageMime | null {
  if (bytes.length >= 8) {
    const isPng =
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    if (isPng) return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

function isImageCandidate(name: string, mimeType: string): boolean {
  const lowerMime = mimeType.trim().toLowerCase()
  if (lowerMime.startsWith('image/')) return true
  return IMAGE_EXT_RE.test(name.trim())
}

function isValidUtf8TextBytes(bytes: Uint8Array): string | null {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] === 0x00) return null
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/**
 * Validates and Base64-encodes selected Lounge composer attachments client-side:
 * - Max 4 attachments per message (counting `existingCount`)
 * - Images: PNG / JPEG / WebP ONLY (`<= 4 MiB`, verified by magic bytes; rejects SVG/GIF)
 * - Files: valid UTF-8 text without NUL bytes (`<= 512 KiB`)
 */
export async function prepareLoungeAttachments(
  files: readonly LoungeAttachmentFileLike[],
  existingCount = 0,
): Promise<LoungePrepareAttachmentsResult> {
  const accepted: LoungeAttachmentDraft[] = []
  const errors: LoungeAttachmentValidationError[] = []
  const baseCount = Math.max(0, Math.floor(existingCount))

  for (const file of files) {
    const fileName = (typeof file.name === 'string' && file.name.trim()) || 'attachment'
    if (baseCount + accepted.length >= LOUNGE_MAX_ATTACHMENTS) {
      errors.push({ fileName, code: 'max_count_exceeded' })
      continue
    }

    const declaredMime = typeof file.type === 'string' ? file.type.trim().toLowerCase() : ''
    const treatAsImage = isImageCandidate(fileName, declaredMime)

    if (treatAsImage) {
      if (
        (declaredMime && !ALLOWED_IMAGE_MIME_SET.has(declaredMime)) ||
        /\.svgz?$|\.gif$|\.bmp$|\.ico$|\.avif$|\.heic$|\.tiff?$/i.test(fileName)
      ) {
        errors.push({ fileName, code: 'unsupported_image_type' })
        continue
      }
      if (typeof file.size === 'number' && file.size > LOUNGE_MAX_IMAGE_BYTES) {
        errors.push({ fileName, code: 'image_too_large' })
        continue
      }
    } else if (typeof file.size === 'number' && file.size > LOUNGE_MAX_FILE_BYTES) {
      errors.push({ fileName, code: 'file_too_large' })
      continue
    }

    if (typeof file.arrayBuffer !== 'function') {
      errors.push({ fileName, code: 'read_failed' })
      continue
    }

    let bytes: Uint8Array
    try {
      const buf = await file.arrayBuffer()
      bytes = new Uint8Array(buf)
    } catch {
      errors.push({ fileName, code: 'read_failed' })
      continue
    }

    if (bytes.byteLength === 0) {
      errors.push({ fileName, code: 'empty_file' })
      continue
    }

    if (treatAsImage) {
      if (bytes.byteLength > LOUNGE_MAX_IMAGE_BYTES) {
        errors.push({ fileName, code: 'image_too_large' })
        continue
      }
      const sniffedMime = detectAllowedImageMagicMime(bytes)
      if (!sniffedMime) {
        errors.push({ fileName, code: 'unsupported_image_type' })
        continue
      }
      try {
        const dataBase64 = uint8ArrayToBase64(bytes)
        accepted.push({
          id: nextAttachmentDraftId(),
          kind: 'image',
          name: fileName,
          mimeType: sniffedMime,
          sizeBytes: bytes.byteLength,
          dataBase64,
          previewUrl: `data:${sniffedMime};base64,${dataBase64}`,
        })
      } catch {
        errors.push({ fileName, code: 'read_failed' })
      }
      continue
    }

    if (bytes.byteLength > LOUNGE_MAX_FILE_BYTES) {
      errors.push({ fileName, code: 'file_too_large' })
      continue
    }
    const decodedText = isValidUtf8TextBytes(bytes)
    if (decodedText === null) {
      errors.push({ fileName, code: 'binary_file_rejected' })
      continue
    }
    try {
      const dataBase64 = uint8ArrayToBase64(bytes)
      const excerpt = decodedText.slice(0, 160).trim()
      accepted.push({
        id: nextAttachmentDraftId(),
        kind: 'file',
        name: fileName,
        mimeType: declaredMime || 'text/plain',
        sizeBytes: bytes.byteLength,
        dataBase64,
        ...(excerpt ? { textPreview: excerpt } : {}),
      })
    } catch {
      errors.push({ fileName, code: 'read_failed' })
    }
  }

  return { accepted, errors }
}

// ---------------------------------------------------------------------------
// Shared Normalization & Profile-Merge Helpers
// ---------------------------------------------------------------------------

function buildProfileMap(
  profiles: readonly ApsisAgentProfileSummaryLike[] | undefined,
): Map<string, LoungeMember> {
  const map = new Map<string, LoungeMember>()
  if (!Array.isArray(profiles)) return map
  for (const profile of profiles) {
    if (!profile?.agentId) continue
    const accent =
      (profile.accentColor ? normalizeHexColor(profile.accentColor) : null) ??
      fallbackAccentForAgent(profile.agentId)
    map.set(profile.agentId, {
      agentId: profile.agentId,
      displayName: profile.displayName?.trim() || profile.agentId,
      bio: typeof profile.bio === 'string' ? profile.bio : '',
      accentColor: accent,
      ...(profile.avatar ? { avatar: profile.avatar } : {}),
      ...(profile.primaryModel ? { primaryModel: profile.primaryModel } : {}),
    })
  }
  return map
}

function normalizeUserPersonas(
  raw: readonly ApsisUserPersonaRecordLike[] | undefined,
): readonly ApsisUserPersonaRecordLike[] {
  if (!Array.isArray(raw)) return []
  const result: ApsisUserPersonaRecordLike[] = []
  for (const item of raw) {
    const personaId = typeof item?.personaId === 'string' ? item.personaId.trim() : ''
    if (!personaId) continue
    const displayName =
      typeof item.displayName === 'string' && item.displayName.trim()
        ? item.displayName.trim()
        : personaId
    result.push({
      personaId,
      displayName,
      bio: typeof item.bio === 'string' ? item.bio : '',
      ...(typeof item.avatar === 'string' && item.avatar.trim()
        ? { avatar: item.avatar.trim() }
        : {}),
      ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
      ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}),
    })
  }
  return result
}

function normalizeDefaultUserPersonaId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function mergeMember(
  raw: ApsisGroupMemberInfoLike | undefined,
  agentId: string,
  profileMap: ReadonlyMap<string, LoungeMember>,
): LoungeMember {
  const prof = profileMap.get(agentId)
  const accent =
    prof?.accentColor ??
    (raw?.accentColor ? normalizeHexColor(raw.accentColor) : null) ??
    fallbackAccentForAgent(agentId)
  const avatar = prof?.avatar ?? raw?.avatar
  const primaryModel = prof?.primaryModel ?? raw?.primaryModel
  return {
    agentId,
    displayName: prof?.displayName ?? raw?.displayName?.trim() ?? agentId,
    bio: prof?.bio ?? raw?.bio ?? '',
    accentColor: accent,
    ...(avatar ? { avatar } : {}),
    ...(primaryModel ? { primaryModel } : {}),
  }
}

function normalizeRelayState(
  rawRelay: ApsisGroupRelayLiveStateLike | null | undefined,
  maxRelayHops: number,
  profileMap: ReadonlyMap<string, LoungeMember>,
  memberMap: ReadonlyMap<string, LoungeMember>,
): LoungeRelayState {
  const phase = normalizePhase(rawRelay)
  const thinkingAgentId =
    typeof rawRelay?.thinkingAgentId === 'string' && rawRelay.thinkingAgentId.trim().length > 0
      ? rawRelay.thinkingAgentId.trim()
      : null
  const activeSpeakerName =
    (typeof rawRelay?.activeSpeakerName === 'string' && rawRelay.activeSpeakerName.trim()) ||
    (thinkingAgentId
      ? (profileMap.get(thinkingAgentId)?.displayName ??
        memberMap.get(thinkingAgentId)?.displayName ??
        thinkingAgentId)
      : null)
  const activeAttemptId =
    typeof rawRelay?.activeAttemptId === 'string' && rawRelay.activeAttemptId.trim().length > 0
      ? rawRelay.activeAttemptId.trim()
      : null
  const queuedAgentIds = Array.isArray(rawRelay?.queuedAgentIds)
    ? rawRelay.queuedAgentIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : []
  const remainingRelayHops =
    typeof rawRelay?.remainingRelayHops === 'number' && Number.isFinite(rawRelay.remainingRelayHops)
      ? Math.max(0, Math.floor(rawRelay.remainingRelayHops))
      : maxRelayHops
  const pendingRetryMessageIds = Array.isArray(rawRelay?.pendingRetryMessageIds)
    ? rawRelay.pendingRetryMessageIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : undefined

  return {
    phase,
    thinkingAgentId,
    activeSpeakerName,
    activeAttemptId,
    queuedAgentIds,
    remainingRelayHops,
    interruptedByUser: Boolean(rawRelay?.interruptedByUser),
    activeTurn:
      typeof rawRelay?.activeTurn === 'number' && Number.isFinite(rawRelay.activeTurn)
        ? Math.max(0, Math.floor(rawRelay.activeTurn))
        : 0,
    currentRelayHop:
      typeof rawRelay?.currentRelayHop === 'number' && Number.isFinite(rawRelay.currentRelayHop)
        ? Math.max(0, Math.floor(rawRelay.currentRelayHop))
        : 0,
    lastSpeakerAgentId:
      typeof rawRelay?.lastSpeakerAgentId === 'string' &&
      rawRelay.lastSpeakerAgentId.trim().length > 0
        ? rawRelay.lastSpeakerAgentId.trim()
        : null,
    ...(pendingRetryMessageIds !== undefined ? { pendingRetryMessageIds } : {}),
  }
}

function normalizeRoomSummary(
  group: ApsisGroupSessionViewLike,
  profileMap: ReadonlyMap<string, LoungeMember>,
  memorySnapshot: ApsisMemorySnapshotLike | null,
  relayOverride: ApsisGroupRelayLiveStateLike | undefined,
  defaultRoutingMode: ApsisGroupRoutingMode,
  defaultMaxRelayHops: number,
): LoungeRoomSummary {
  const rawMembersById = new Map<string, ApsisGroupMemberInfoLike>()
  if (Array.isArray(group.members)) {
    for (const m of group.members) {
      if (m?.agentId) rawMembersById.set(m.agentId, m)
    }
  }
  const memberIds =
    Array.isArray(group.memberAgentIds) && group.memberAgentIds.length > 0
      ? [...group.memberAgentIds]
      : [...rawMembersById.keys()]

  const members = memberIds.map(agentId =>
    mergeMember(rawMembersById.get(agentId), agentId, profileMap),
  )
  const memberMap = new Map<string, LoungeMember>(members.map(m => [m.agentId, m]))

  const maxRelayHops = clampRelayHops(group.maxRelayHops, defaultMaxRelayHops)
  const effectiveRelay = relayOverride ?? group.relay
  const relay = normalizeRelayState(effectiveRelay, maxRelayHops, profileMap, memberMap)

  const memFromSnap = lookupBySessionId(memorySnapshot?.sessionModes, group.sessionId)
  const memoryMode: ApsisGroupMemoryMode =
    group.memoryMode === 'incognito' || group.memoryMode === 'readonly'
      ? group.memoryMode
      : normalizeMemoryMode(memFromSnap)

  const speakerAttributionCount =
    typeof group.speakerAttributionCount === 'number' &&
    Number.isFinite(group.speakerAttributionCount)
      ? Math.max(0, Math.floor(group.speakerAttributionCount))
      : Object.keys(group.speakerByMessageId ?? {}).length

  const memoryModeLocked =
    typeof group.memoryModeLocked === 'boolean'
      ? group.memoryModeLocked
      : speakerAttributionCount > 0 || relay.activeTurn > 0

  const rawUsage = group.contextUsage
  const rawEstimated =
    rawUsage &&
    typeof rawUsage.estimatedTokens === 'number' &&
    Number.isFinite(rawUsage.estimatedTokens)
      ? Math.max(0, Math.round(rawUsage.estimatedTokens))
      : rawUsage && typeof rawUsage.usedTokens === 'number' && Number.isFinite(rawUsage.usedTokens)
        ? Math.max(0, Math.round(rawUsage.usedTokens))
        : null
  const rawWindow =
    rawUsage &&
    typeof rawUsage.contextWindow === 'number' &&
    Number.isFinite(rawUsage.contextWindow) &&
    rawUsage.contextWindow > 0
      ? Math.max(1, Math.round(rawUsage.contextWindow))
      : null
  const contextUsage =
    rawUsage && rawEstimated !== null
      ? {
          estimatedTokens: rawEstimated,
          usedTokens: rawEstimated,
          contextWindow: rawWindow,
          percent:
            rawWindow !== null
              ? Math.max(0, Math.min(100, Math.round((rawEstimated / rawWindow) * 100)))
              : typeof rawUsage.percent === 'number' && Number.isFinite(rawUsage.percent)
                ? Math.max(0, Math.min(100, Math.round(rawUsage.percent)))
                : null,
          systemTokens:
            typeof rawUsage.systemTokens === 'number' && Number.isFinite(rawUsage.systemTokens)
              ? Math.max(0, Math.round(rawUsage.systemTokens))
              : 0,
          messageTokens:
            typeof rawUsage.messageTokens === 'number' && Number.isFinite(rawUsage.messageTokens)
              ? Math.max(0, Math.round(rawUsage.messageTokens))
              : 0,
          surfaceMessageCount:
            typeof rawUsage.surfaceMessageCount === 'number' &&
            Number.isFinite(rawUsage.surfaceMessageCount)
              ? Math.max(0, Math.round(rawUsage.surfaceMessageCount))
              : 0,
          canCompact: Boolean(rawUsage.canCompact),
        }
      : undefined

  return {
    sessionId: group.sessionId,
    groupId: group.groupId ?? group.sessionId,
    title: typeof group.title === 'string' ? group.title : '',
    topic: typeof group.topic === 'string' ? group.topic : '',
    state: group.state === 'indexed' ? 'indexed' : 'loaded',
    memberAgentIds: memberIds,
    members,
    maxRelayHops,
    routingMode: normalizeRoutingMode(group.routingMode, defaultRoutingMode),
    memoryMode,
    memoryModeLocked,
    ...(contextUsage ? { contextUsage } : {}),
    hideHumanIdentity: Boolean(group.hideHumanIdentity),
    ...(typeof group.humanBio === 'string' ? { humanBio: group.humanBio } : {}),
    ...(typeof group.userPersonaId === 'string' && group.userPersonaId.trim()
      ? { userPersonaId: group.userPersonaId.trim() }
      : {}),
    ...(typeof group.effectiveHumanDisplayName === 'string' &&
    group.effectiveHumanDisplayName.trim()
      ? { effectiveHumanDisplayName: group.effectiveHumanDisplayName.trim() }
      : {}),
    ...(typeof group.effectiveHumanBio === 'string' && group.effectiveHumanBio.trim()
      ? { effectiveHumanBio: group.effectiveHumanBio.trim() }
      : {}),
    ...(typeof group.effectiveHumanAvatar === 'string' && group.effectiveHumanAvatar.trim()
      ? { effectiveHumanAvatar: group.effectiveHumanAvatar.trim() }
      : {}),
    ...(group.resolvedUserPersonaId !== undefined
      ? {
          resolvedUserPersonaId:
            typeof group.resolvedUserPersonaId === 'string' && group.resolvedUserPersonaId.trim()
              ? group.resolvedUserPersonaId.trim()
              : null,
        }
      : {}),
    ...(typeof group.userPersonaMissing === 'boolean'
      ? { userPersonaMissing: group.userPersonaMissing }
      : {}),
    relay,
    speakerAttributionCount,
    createdAt: group.createdAt ?? '',
    updatedAt: group.updatedAt ?? group.createdAt ?? '',
  }
}

function normalizeAttachments(
  attachments: readonly ApsisGroupTimelineAttachmentLike[] | undefined,
): readonly LoungeMessageAttachment[] | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined
  return attachments.map(att => ({
    ...(att.id ? { id: att.id } : {}),
    kind: att.kind === 'image' ? 'image' : 'file',
    name: att.name || 'attachment',
    mimeType: att.mimeType || 'application/octet-stream',
    ...(typeof att.sizeBytes === 'number' ? { sizeBytes: att.sizeBytes } : {}),
    ...(att.previewUrl ? { previewUrl: att.previewUrl } : {}),
    ...(att.textPreview ? { textPreview: att.textPreview } : {}),
  }))
}

function enrichSpeaker(
  rawSpeaker: ApsisGroupTimelineMessageLike['speaker'] | LoungeMessageSpeaker | undefined,
  room: LoungeRoomSummary | undefined,
  profileMap: ReadonlyMap<string, LoungeMember>,
): LoungeMessageSpeaker | undefined {
  if (!rawSpeaker?.agentId) return undefined
  const prof = profileMap.get(rawSpeaker.agentId)
  const activeMember = room?.members.find(m => m.agentId === rawSpeaker.agentId)
  const accentColor =
    prof?.accentColor ??
    activeMember?.accentColor ??
    (rawSpeaker.accentColor ? normalizeHexColor(rawSpeaker.accentColor) : null) ??
    fallbackAccentForAgent(rawSpeaker.agentId)
  const avatar = prof?.avatar ?? activeMember?.avatar ?? rawSpeaker.avatar
  const displayName =
    prof?.displayName ?? activeMember?.displayName ?? rawSpeaker.displayName ?? rawSpeaker.agentId
  const removed = room ? !room.memberAgentIds.includes(rawSpeaker.agentId) : false

  const recallSummary =
    Array.isArray(rawSpeaker.recallSummary) && rawSpeaker.recallSummary.length > 0
      ? rawSpeaker.recallSummary.map(item => ({
          itemId: item.itemId,
          ...(item.sinceDate ? { sinceDate: item.sinceDate } : {}),
          sourceKind: item.sourceKind,
          ...(typeof item.summary === 'string' && item.summary.trim()
            ? { summary: item.summary.trim() }
            : {}),
        }))
      : undefined
  const retryOfMessageId =
    typeof rawSpeaker.retryOfMessageId === 'string' && rawSpeaker.retryOfMessageId.trim()
      ? rawSpeaker.retryOfMessageId.trim()
      : undefined

  return {
    agentId: rawSpeaker.agentId,
    displayName,
    accentColor,
    ...(avatar ? { avatar } : {}),
    relayHop: typeof rawSpeaker.relayHop === 'number' ? rawSpeaker.relayHop : 1,
    turn: typeof rawSpeaker.turn === 'number' ? rawSpeaker.turn : 0,
    ...(rawSpeaker.provider ? { provider: rawSpeaker.provider } : {}),
    ...(rawSpeaker.model ? { model: rawSpeaker.model } : {}),
    ...(recallSummary ? { recallSummary } : {}),
    ...(rawSpeaker.error ? { error: rawSpeaker.error } : {}),
    ...(retryOfMessageId ? { retryOfMessageId } : {}),
    ...(removed ? { removed: true } : {}),
  }
}

function normalizeTimelineMessage(
  raw: ApsisGroupTimelineMessageLike,
  room: LoungeRoomSummary | undefined,
  rawGroup: ApsisGroupSessionViewLike | undefined,
  profileMap: ReadonlyMap<string, LoungeMember>,
  fallbackNowMs: number,
): LoungeMessage {
  const speakerRaw =
    raw.speaker ??
    (raw.role === 'assistant' ? rawGroup?.speakerByMessageId?.[raw.id] : undefined)
  const speaker = enrichSpeaker(speakerRaw, room, profileMap)
  const attachments = normalizeAttachments(raw.attachments)
  const senderDisplayName =
    typeof raw.senderDisplayName === 'string' && raw.senderDisplayName.trim()
      ? raw.senderDisplayName.trim()
      : undefined

  return {
    id: raw.id,
    seq: typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : 0,
    role: raw.role,
    text: typeof raw.text === 'string' ? raw.text : '',
    ...(typeof raw.reasoning === 'string' && raw.reasoning.length > 0
      ? { reasoning: raw.reasoning }
      : {}),
    ...(senderDisplayName ? { senderDisplayName } : {}),
    ...(attachments ? { attachments } : {}),
    createdAt: parseTimestampMs(raw.createdAt, fallbackNowMs),
    ...(raw.interrupted ? { interrupted: true } : {}),
    ...(speaker ? { speaker } : {}),
  }
}

function sortTimelineMessages(messages: readonly LoungeMessage[]): readonly LoungeMessage[] {
  return [...messages].sort((a, b) => {
    if (Boolean(a.optimistic) !== Boolean(b.optimistic)) {
      return a.optimistic ? 1 : -1
    }
    if (a.seq !== b.seq) return a.seq - b.seq
    return a.createdAt - b.createdAt
  })
}

function createEmptyTimeline(sessionId: string): LoungeRoomTimelineState {
  return {
    sessionId,
    messages: [],
    liveDrafts: [],
    hasMore: false,
    nextBeforeSeq: null,
    loading: false,
    loadingOlder: false,
    streamConnected: false,
    streamDisconnected: false,
    streamError: null,
    error: null,
  }
}

// ---------------------------------------------------------------------------
// 1. Live Lounge Adapter (`apsisGroupChatClient` + `apsisAgentProfileClient` + `apsisMemoryClient`)
// ---------------------------------------------------------------------------

const DEFAULT_MESSAGE_PAGE_LIMIT = 50
/** Unified global SSE socket budget across Focus Lounge + all floating Lounge windows + hidden busy rooms. */
const MAX_CONCURRENT_LOUNGE_SSE = 3
const MAX_BACKGROUND_HIDDEN_STREAMS = 1
const EPHEMERAL_SEND_STREAM_IDLE_TIMEOUT_MS = 15_000

export interface LoungeRetainRoomOptions {
  /**
   * Set `false` for hidden keep-alive tabs (e.g. inactive Atlas floating tabs) so idle hidden
   * tabs preserve DOM/timeline state while releasing live SSE sockets to avoid HTTP/1.1 pool exhaustion.
   * Defaults to `true`.
   */
  readonly active?: boolean
}

export type LoungeRetainRelease = (() => void) & {
  /** Updates this retainer's visible/active state without dropping its retention refCount. */
  readonly setActive?: (active: boolean) => void
}

/**
 * Creates a resilient live Lounge adapter connected to `apsisGroupChatClient`,
 * `apsisAgentProfileClient`, and `apsisMemoryClient` via Cordis soft-service lookup +
 * `internal/service` dynamic rebinding. Handles hot-disable (`available: false`),
 * profile avatar/accent enrichment (including removed past speakers), race-free
 * per-room SSE streaming (`liveDrafts` keyed by `attemptId`), optimistic user messages,
 * and client-side attachment validation/encoding.
 */
export function createLiveLoungeAdapter(
  ctx: LiveLoungeContextLike | null | undefined,
  options: LiveLoungeAdapterOptions = {},
): LoungeAdapter {
  let disposed = false
  const cleanups: (() => void)[] = []
  const defaultLimit = options.defaultMessageLimit ?? DEFAULT_MESSAGE_PAGE_LIMIT

  const getClients = () => readApsisClients(ctx)

  let activeRoomId: string | null = null
  const timelines = new Map<string, LoungeRoomTimelineState>()
  const relayOverrides = new Map<
    string,
    { readonly relay: ApsisGroupRelayLiveStateLike; readonly baseRevision: number | undefined }
  >()
  const roomOverrides = new Map<
    string,
    { readonly view: ApsisGroupSessionViewLike; readonly baseRevision: number | undefined }
  >()
  const lastAuthoritativeGroupsByNorm = new Map<string, ApsisGroupSessionViewLike>()
  const pendingCreatedRooms = new Map<
    string,
    {
      readonly view: ApsisGroupSessionViewLike
      readonly baseRevision: number | undefined
      snapshotsSeen: number
    }
  >()
  const loadedMessageRooms = new Set<string>()
  const needsBackfillRooms = new Set<string>()
  const pendingHandshakeBackfillRooms = new Set<string>()
  let lastKnownUpstreamNorms = new Set<string>(
    (getClients().groupChat?.store.getSnapshot()?.groups ?? [])
      .map(g => normalizeApsisSessionId(g.sessionId))
      .filter(Boolean),
  )
  const inFlightOpens = new Map<string, Promise<LoungeRoomSummary>>()
  const updateQueues = new Map<string, Promise<unknown>>()
  const pendingUpdatesByRoom = new Map<string, Set<Promise<unknown>>>()
  const updateSeqByRoom = new Map<string, number>()
  const appliedUpdateSeqByRoom = new Map<string, number>()
  const roomDeleteGenByRoom = new Map<string, number>()
  const timelineErrorGenByRoom = new Map<string, number>()
  const pendingDeleteArchiveSets = new Map<string, ReadonlySet<string>>()

  interface RetainedRoomStream {
    sessionId: string
    refCount: number
    activeRefCount: number
    lastActivatedSeq: number
    unsub: (() => void) | null
    handshakeCompleted: boolean
    handshakeGen: number
    needsPostHandshakeCatchup: boolean
    subGen: number
    ephemeral: boolean
    ephemeralSawActivity: boolean
    ephemeralTimer: ReturnType<typeof setTimeout> | null
  }
  const retainedRooms = new Map<string, RetainedRoomStream>()
  const inFlightHydrations = new Map<string, number>()
  const inFlightSendsByRoom = new Map<string, number>()
  const latestLoadSeqByRoom = new Map<string, number>()
  const appliedLatestLoadSeqByRoom = new Map<string, number>()
  const historyResetGenByRoom = new Map<string, number>()
  const historyConfirmedIdsByRoom = new Map<string, Set<string>>()
  const lastUpstreamRoomSigByNorm = new Map<string, string>()
  const failedHydrateRooms = new Set<string>()

  let nonceSeq = 0
  let selectGen = 0
  let streamErrorSeq = 0
  let relaySyncSeq = 0
  let serviceGeneration = 0
  let hydrationTokenSeq = 0
  let retainActivateSeq = 0
  let loadMessagesSeq = 0

  const clearEphemeralTimer = (entry: RetainedRoomStream | undefined): void => {
    if (entry && entry.ephemeralTimer !== null) {
      clearTimeout(entry.ephemeralTimer)
      entry.ephemeralTimer = null
    }
  }

  const isFocusRoom = (norm: string): boolean =>
    Boolean(activeRoomId && normalizeApsisSessionId(activeRoomId) === norm)

  const isRoomRetained = (norm: string): boolean => (retainedRooms.get(norm)?.refCount ?? 0) > 0

  const isRoomActiveRetained = (norm: string): boolean =>
    (retainedRooms.get(norm)?.activeRefCount ?? 0) > 0

  const isRoomKeptAlive = (norm: string): boolean => isRoomRetained(norm) || isFocusRoom(norm)

  const hasRoomStream = (norm: string): boolean => retainedRooms.get(norm)?.unsub != null

  const isHandshakeCompleted = (norm: string): boolean =>
    Boolean(retainedRooms.get(norm)?.handshakeCompleted)

  const disconnectRoomStream = (
    norm: string,
    opts?: { readonly removeEntry?: boolean },
  ): void => {
    const entry = retainedRooms.get(norm)
    if (!entry) return
    clearEphemeralTimer(entry)
    entry.ephemeral = false
    entry.ephemeralSawActivity = false
    const unsub = entry.unsub
    const hadUnsub = unsub !== null
    entry.unsub = null
    entry.handshakeCompleted = false
    entry.needsPostHandshakeCatchup = false
    entry.subGen += 1
    pendingHandshakeBackfillRooms.delete(norm)
    if (opts?.removeEntry || (entry.refCount <= 0 && !isFocusRoom(norm))) {
      retainedRooms.delete(norm)
    }
    unsub?.()
    if (hadUnsub) {
      if (loadedMessageRooms.has(norm)) {
        needsBackfillRooms.add(norm)
      }
      const existing = timelines.get(norm)
      if (existing && existing.streamConnected) {
        timelines.set(norm, { ...existing, streamConnected: false })
      }
    }
  }

  const disconnectUnretainedStreams = (exceptNorm?: string): void => {
    for (const [norm, entry] of [...retainedRooms.entries()]) {
      if (entry.refCount <= 0 && norm !== exceptNorm) {
        disconnectRoomStream(norm, { removeEntry: true })
      }
    }
  }

  const disconnectAllRoomStreams = (opts?: { readonly preserveRefCounts?: boolean }): void => {
    for (const [norm, entry] of [...retainedRooms.entries()]) {
      if (opts?.preserveRefCounts && entry.refCount > 0) {
        disconnectRoomStream(norm, { removeEntry: false })
      } else {
        disconnectRoomStream(norm, { removeEntry: true })
      }
    }
    if (!opts?.preserveRefCounts) {
      retainedRooms.clear()
    }
  }

  const getRawGroupByNorm = (
    groupSnapshot: ApsisGroupChatSnapshotLike | null,
    normId: string,
  ): ApsisGroupSessionViewLike | undefined => {
    const fromSnap = groupSnapshot?.groups?.find(
      g => normalizeApsisSessionId(g.sessionId) === normId,
    )
    const override = roomOverrides.get(normId)
    if (fromSnap) {
      return override ? override.view : fromSnap
    }
    const pending = pendingCreatedRooms.get(normId)
    if (pending) return pending.view
    if (!groupSnapshot && override) return override.view
    return undefined
  }

  const isRoomBusy = (norm: string): boolean => {
    if ((inFlightSendsByRoom.get(norm) ?? 0) > 0) return true
    const tl = timelines.get(norm)
    if (tl && tl.liveDrafts.length > 0) return true
    const overrideRelay = relayOverrides.get(norm)?.relay
    const groupSnap = getClients().groupChat?.store.getSnapshot() ?? null
    const rawGroup = getRawGroupByNorm(groupSnap, norm)
    const relay = overrideRelay ?? rawGroup?.relay
    if (relay) {
      if (
        Boolean(relay.thinkingAgentId) ||
        Boolean(relay.activeAttemptId) ||
        (relay.phase !== undefined && relay.phase !== 'idle') ||
        (relay.queuedAgentIds?.length ?? 0) > 0 ||
        (relay.pendingUserQueueSize ?? 0) > 0
      ) {
        return true
      }
    }
    return false
  }

  /**
   * R2-P1-02: Computes the single unified global SSE connection budget (`MAX_CONCURRENT_LOUNGE_SSE`)
   * across Focus Lounge + all floating Lounge windows + hidden busy streams so opening 6+ active
   * Lounge rooms never exhausts the browser's HTTP/1.1 6-connection pool.
   *
   * Priority order:
   *   0. Focus `activeRoomId`
   *   1. Most recently activated/focused visible retained room (`lastActivatedSeq`)
   *   2. Busy visible retained rooms (`isRoomBusy`), by `lastActivatedSeq` desc
   *   3. Other visible retained rooms, by `lastActivatedSeq` desc
   *   4. Hidden busy retained rooms (capped at `MAX_BACKGROUND_HIDDEN_STREAMS`), by `lastActivatedSeq` desc
   */
  const computeAllowedLiveStreamNorms = (opts?: {
    readonly allowClosedNorm?: string
    readonly ephemeralNorm?: string
  }): ReadonlySet<string> => {
    const allowed: string[] = []
    const seen = new Set<string>()
    const tryAdd = (norm: string): boolean => {
      if (!norm || seen.has(norm) || allowed.length >= MAX_CONCURRENT_LOUNGE_SSE) return false
      seen.add(norm)
      allowed.push(norm)
      return true
    }

    const focusNorm = activeRoomId ? normalizeApsisSessionId(activeRoomId) : ''
    if (
      focusNorm &&
      (opts?.allowClosedNorm === focusNorm || !timelines.get(focusNorm)?.streamClosed)
    ) {
      tryAdd(focusNorm)
    }

    // R4-P2-01: Unretained ephemeral direct-send streams (at most 1) share the same unified
    // global `MAX_CONCURRENT_LOUNGE_SSE (3)` budget so direct send/retry never overflows to 4 sockets.
    let ephemeralAdded = false
    if (
      opts?.ephemeralNorm &&
      !isRoomKeptAlive(opts.ephemeralNorm) &&
      (opts.allowClosedNorm === opts.ephemeralNorm ||
        !timelines.get(opts.ephemeralNorm)?.streamClosed)
    ) {
      ephemeralAdded = tryAdd(opts.ephemeralNorm)
    }
    if (!ephemeralAdded) {
      for (const [norm, entry] of retainedRooms.entries()) {
        if (!entry.ephemeral || entry.refCount > 0 || entry.unsub === null || seen.has(norm)) {
          continue
        }
        if (opts?.allowClosedNorm !== norm && timelines.get(norm)?.streamClosed) continue
        if (tryAdd(norm)) {
          ephemeralAdded = true
          break
        }
      }
    }

    const visibleEntries: Array<{
      readonly norm: string
      readonly lastActivatedSeq: number
      readonly busy: boolean
    }> = []
    const hiddenBusyEntries: Array<{
      readonly norm: string
      readonly lastActivatedSeq: number
    }> = []

    for (const [norm, entry] of retainedRooms.entries()) {
      if (entry.refCount <= 0 || seen.has(norm)) continue
      if (opts?.allowClosedNorm !== norm && timelines.get(norm)?.streamClosed) continue
      if (entry.activeRefCount > 0) {
        visibleEntries.push({
          norm,
          lastActivatedSeq: entry.lastActivatedSeq,
          busy: isRoomBusy(norm),
        })
      } else if (MAX_BACKGROUND_HIDDEN_STREAMS > 0 && isRoomBusy(norm)) {
        hiddenBusyEntries.push({ norm, lastActivatedSeq: entry.lastActivatedSeq })
      }
    }

    visibleEntries.sort((a, b) => b.lastActivatedSeq - a.lastActivatedSeq)
    if (visibleEntries.length > 0) {
      // Tier 1: Most recently activated visible retained room always claims priority behind Focus.
      tryAdd(visibleEntries[0]!.norm)
    }
    // Tier 2: Busy visible retained rooms.
    for (const item of visibleEntries) {
      if (item.busy) tryAdd(item.norm)
    }
    // Tier 3: Other visible retained rooms (most recently activated first).
    for (const item of visibleEntries) {
      tryAdd(item.norm)
    }
    // Tier 4: Hidden busy retained rooms (strictly capped at MAX_BACKGROUND_HIDDEN_STREAMS).
    hiddenBusyEntries.sort((a, b) => b.lastActivatedSeq - a.lastActivatedSeq)
    let hiddenAdded = 0
    for (const item of hiddenBusyEntries) {
      if (hiddenAdded >= MAX_BACKGROUND_HIDDEN_STREAMS) break
      if (tryAdd(item.norm)) {
        hiddenAdded += 1
      }
    }

    return new Set(allowed)
  }

  const shouldRoomHaveLiveStream = (
    norm: string,
    allowedLiveNorms?: ReadonlySet<string>,
    opts?: { readonly allowClosedNorm?: string; readonly ephemeralNorm?: string },
  ): boolean => {
    const allowed = allowedLiveNorms ?? computeAllowedLiveStreamNorms(opts)
    return allowed.has(norm)
  }

  const scheduleEphemeralStreamCleanup = (norm: string, entry: RetainedRoomStream): void => {
    clearEphemeralTimer(entry)
    if (disposed || !entry.ephemeral || isRoomKeptAlive(norm)) return
    entry.ephemeralTimer = setTimeout(() => {
      entry.ephemeralTimer = null
      const live = retainedRooms.get(norm)
      if (disposed || live !== entry || !live.ephemeral || isRoomKeptAlive(norm)) return
      if (!isRoomBusy(norm)) {
        disconnectRoomStream(norm, { removeEntry: true })
        reconcileRetainedRooms()
        syncState()
      } else {
        scheduleEphemeralStreamCleanup(norm, live)
      }
    }, EPHEMERAL_SEND_STREAM_IDLE_TIMEOUT_MS)
  }

  const buildSnapshot = (): LoungeSnapshot => {
    const clients = getClients()
    const groupClient = clients.groupChat
    const groupSnapshot = groupClient?.store.getSnapshot() ?? null
    const agentsSnapshot = clients.agentProfile?.store.getSnapshot() ?? null
    const memorySnapshot = clients.memory?.store.getSnapshot() ?? null

    const profileMap = buildProfileMap(agentsSnapshot?.profiles)
    const availableProfiles = [...profileMap.values()]
    const userPersonas = normalizeUserPersonas(agentsSnapshot?.userPersonas)
    const defaultUserPersonaId = normalizeDefaultUserPersonaId(agentsSnapshot?.activeUserPersonaId)

    if (!groupClient) {
      return {
        available: false,
        roomsAuthoritative: false,
        memoryConnected: Boolean(clients.memory),
        defaultRoutingMode: 'mention_and_judge',
        defaultMaxRelayHops: 3,
        humanDisplayName: 'User',
        interruptActiveStreamOnUserMessage: true,
        enablePerTurnMemoryRecall: true,
        sharePublicFactsInGroup: true,
        rooms: [],
        availableProfiles,
        userPersonas,
        defaultUserPersonaId,
        activeRoomId: null,
        timelines: {},
        lastError: null,
      }
    }

    const defaultRoutingMode = normalizeRoutingMode(groupSnapshot?.defaultRoutingMode)
    const defaultMaxRelayHops = clampRelayHops(groupSnapshot?.defaultMaxRelayHops, 3)

    const hasAuthoritativeGroups = Array.isArray(groupSnapshot?.groups)
    // Treat the room list as authoritative only when both backend index scan completed
    // (`indexReady !== false`) AND durable persistence is connected (`persistenceConnected !== false`),
    // preventing false draft pruning or modal dismissal during transient scans/disconnects.
    const roomsAuthoritative =
      hasAuthoritativeGroups &&
      groupSnapshot?.indexReady !== false &&
      groupSnapshot?.persistenceConnected !== false
    const mergedGroupsByNorm = new Map<string, ApsisGroupSessionViewLike>()
    for (const g of groupSnapshot?.groups ?? []) {
      const norm = normalizeApsisSessionId(g.sessionId)
      if (norm) mergedGroupsByNorm.set(norm, g)
    }
    if (roomsAuthoritative) {
      lastAuthoritativeGroupsByNorm.clear()
      for (const [norm, g] of mergedGroupsByNorm.entries()) {
        lastAuthoritativeGroupsByNorm.set(norm, g)
      }
    } else {
      // P1-06: Preserve previously authoritative rooms across transient non-authoritative snapshots
      // so activeRoom & settings state never jump away when an incomplete scan arrives.
      for (const [norm, prevGroup] of lastAuthoritativeGroupsByNorm.entries()) {
        if (!mergedGroupsByNorm.has(norm)) {
          mergedGroupsByNorm.set(norm, prevGroup)
        }
      }
    }
    for (const [norm, override] of roomOverrides.entries()) {
      const fromSnap = mergedGroupsByNorm.get(norm)
      // Never reinstate a room removed from an authoritative upstream snapshot.
      if (!fromSnap) {
        if (!roomsAuthoritative) {
          mergedGroupsByNorm.set(norm, override.view)
        }
      } else {
        mergedGroupsByNorm.set(norm, override.view)
      }
    }
    for (const [norm, pending] of pendingCreatedRooms.entries()) {
      if (!mergedGroupsByNorm.has(norm)) {
        mergedGroupsByNorm.set(norm, pending.view)
      }
    }

    const rooms = [...mergedGroupsByNorm.values()]
      .map(group => {
        const norm = normalizeApsisSessionId(group.sessionId)
        return normalizeRoomSummary(
          group,
          profileMap,
          memorySnapshot,
          relayOverrides.get(norm)?.relay,
          defaultRoutingMode,
          defaultMaxRelayHops,
        )
      })
      .sort(
        (a, b) =>
          parseTimestampMs(b.updatedAt || b.createdAt, 0) -
          parseTimestampMs(a.updatedAt || a.createdAt, 0),
      )

    const roomByNorm = new Map<string, LoungeRoomSummary>(
      rooms.map(room => [normalizeApsisSessionId(room.sessionId), room]),
    )

    // Re-enrich cached timelines with latest profile avatars/accents and removed-member flags.
    const timelineRecord: Record<string, LoungeRoomTimelineState> = {}
    for (const [norm, state] of timelines.entries()) {
      const room = roomByNorm.get(norm)
      const enrichedMessages = state.messages.map(msg => {
        if (!msg.speaker) return msg
        const updatedSpeaker = enrichSpeaker(msg.speaker, room, profileMap)
        return updatedSpeaker ? { ...msg, speaker: updatedSpeaker } : msg
      })
      const enrichedDrafts = state.liveDrafts.map(draft => {
        const prof = profileMap.get(draft.agentId)
        const activeMember = room?.members.find(m => m.agentId === draft.agentId)
        const accentColor = prof?.accentColor ?? activeMember?.accentColor ?? draft.accentColor
        const avatar = prof?.avatar ?? activeMember?.avatar ?? draft.avatar
        const displayName = prof?.displayName ?? activeMember?.displayName ?? draft.displayName
        return {
          ...draft,
          displayName,
          accentColor,
          ...(avatar ? { avatar } : {}),
        }
      })
      const key = room?.sessionId ?? state.sessionId
      timelineRecord[key] = {
        ...state,
        sessionId: key,
        messages: enrichedMessages,
        liveDrafts: enrichedDrafts,
      }
    }

    const resolvedActiveId =
      activeRoomId && roomByNorm.has(normalizeApsisSessionId(activeRoomId))
        ? (roomByNorm.get(normalizeApsisSessionId(activeRoomId))?.sessionId ?? activeRoomId)
        : activeRoomId

    return {
      available: true,
      roomsAuthoritative,
      memoryConnected:
        typeof groupSnapshot?.memoryConnected === 'boolean'
          ? groupSnapshot.memoryConnected
          : Boolean(clients.memory),
      ...(typeof groupSnapshot?.autoCompactionThresholdRatio === 'number' &&
      Number.isFinite(groupSnapshot.autoCompactionThresholdRatio)
        ? { autoCompactionThresholdRatio: groupSnapshot.autoCompactionThresholdRatio }
        : {}),
      defaultRoutingMode,
      defaultMaxRelayHops,
      humanDisplayName: groupSnapshot?.humanDisplayName?.trim() || 'User',
      interruptActiveStreamOnUserMessage:
        groupSnapshot?.interruptActiveStreamOnUserMessage ?? true,
      enablePerTurnMemoryRecall: groupSnapshot?.enablePerTurnMemoryRecall ?? true,
      sharePublicFactsInGroup: groupSnapshot?.sharePublicFactsInGroup ?? true,
      rooms,
      availableProfiles,
      userPersonas,
      defaultUserPersonaId,
      activeRoomId: resolvedActiveId,
      timelines: timelineRecord,
      lastError: groupSnapshot?.lastError ?? null,
    }
  }

  const stateBox = createBox<LoungeSnapshot>(buildSnapshot())
  const syncState = (): void => {
    if (!disposed) {
      stateBox.set(buildSnapshot())
    }
  }

  const readHostLocale = (): LoungeLocale => {
    if (options.localeObservable) {
      return normalizeLocale(options.localeObservable.getSnapshot())
    }
    const localeService = softService<LocaleServiceLike>(ctx, 'locale')
    const snap = localeService?.getLocale?.() ?? localeService?.getSnapshot?.()
    return normalizeLocale(snap)
  }

  const localeBox = createBox<LoungeLocale>(readHostLocale())
  const syncLocale = (): void => {
    if (!disposed) {
      localeBox.set(readHostLocale())
    }
  }

  if (options.localeObservable) {
    cleanups.push(attachLocaleMirror(options.localeObservable, localeBox, () => disposed))
  }

  const requireGroupClient = (): ApsisGroupChatClientLike => {
    const client = getClients().groupChat
    if (!client) {
      throw new Error('Group chat client service is unavailable')
    }
    return client
  }

  const ensureTimeline = (sessionId: string): LoungeRoomTimelineState => {
    const norm = normalizeApsisSessionId(sessionId)
    let entry = timelines.get(norm)
    if (!entry) {
      entry = createEmptyTimeline(sessionId)
      timelines.set(norm, entry)
    }
    return entry
  }

  const updateTimeline = (
    sessionId: string,
    updater: (prev: LoungeRoomTimelineState) => LoungeRoomTimelineState,
  ): void => {
    const norm = normalizeApsisSessionId(sessionId)
    const prev = ensureTimeline(sessionId)
    timelines.set(norm, updater(prev))
    syncState()
  }

  const callGetMessages = async (
    client: ApsisGroupChatClientLike,
    sessionId: string,
    opts?: { readonly beforeSeq?: number; readonly limit?: number },
  ) => {
    if (typeof client.getMessages === 'function') {
      return client.getMessages(sessionId, opts)
    }
    if (typeof client.invokeAction === 'function') {
      return client.invokeAction<{
        readonly sessionId: string
        readonly messages: readonly ApsisGroupTimelineMessageLike[]
        readonly hasMore: boolean
        readonly nextBeforeSeq: number | null
      }>(
        {
          action: 'get_messages',
          sessionId,
          ...(opts?.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        },
        { skipRefresh: true },
      )
    }
    throw new Error('Group chat client does not support getMessages')
  }

  const loadMessages = async (
    sessionId: string,
    opts?: { readonly beforeSeq?: number; readonly limit?: number; readonly background?: boolean },
  ): Promise<void> => {
    if (disposed) return
    const client = requireGroupClient()
    const norm = normalizeApsisSessionId(sessionId)
    const startServiceGen = serviceGeneration
    const startDeleteGen = roomDeleteGenByRoom.get(norm) ?? 0
    const startHistoryResetGen = historyResetGenByRoom.get(norm) ?? 0
    const startErrorGen = timelineErrorGenByRoom.get(norm) ?? 0
    const startStreamErrorSeq = timelines.get(norm)?.streamErrorSeq ?? 0
    const isOlder = opts?.beforeSeq !== undefined
    const isBackground = Boolean(opts?.background)
    const suppressLoadingFlash = isBackground && loadedMessageRooms.has(norm)

    // R2-P2-01: Only a non-older history fetch that STARTS after the active SSE stream's handshake
    // completed can satisfy `needsPostHandshakeCatchup`. Track monotonic `loadSeq` so an older
    // pre-handshake response resolving late can never overwrite a newer post-handshake refresh.
    const loadSeq = isOlder ? 0 : ++loadMessagesSeq
    if (!isOlder) {
      latestLoadSeqByRoom.set(norm, loadSeq)
    }
    const entryAtStart = retainedRooms.get(norm)
    const startedAfterHandshake = Boolean(
      !isOlder &&
        entryAtStart &&
        entryAtStart.unsub !== null &&
        entryAtStart.handshakeCompleted &&
        entryAtStart.needsPostHandshakeCatchup,
    )
    const startedAfterSubGen = entryAtStart?.subGen ?? 0
    const startedAfterHandshakeGen = entryAtStart?.handshakeGen ?? 0
    if (startedAfterHandshake && entryAtStart) {
      entryAtStart.needsPostHandshakeCatchup = false
    }

    updateTimeline(sessionId, prev => ({
      ...prev,
      loading: isOlder || suppressLoadingFlash ? prev.loading : true,
      loadingOlder: isOlder ? true : prev.loadingOlder,
      error: isBackground ? prev.error : null,
    }))

    try {
      const res = await callGetMessages(client, sessionId, {
        ...(opts?.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
        limit: opts?.limit ?? defaultLimit,
      })
      if (
        disposed ||
        serviceGeneration !== startServiceGen ||
        (roomDeleteGenByRoom.get(norm) ?? 0) !== startDeleteGen
      ) {
        return
      }
      // R3-P2-01: Discard stale `loadEarlierMessages` responses that started before a non-older
      // history reset so a slow older-page fetch cannot overwrite the newly adopted cursor/timeline.
      if (isOlder && (historyResetGenByRoom.get(norm) ?? 0) !== startHistoryResetGen) {
        return
      }
      if (!isOlder && loadSeq < (appliedLatestLoadSeqByRoom.get(norm) ?? 0)) {
        return
      }
      if (!isOlder) {
        appliedLatestLoadSeqByRoom.set(norm, loadSeq)
      }

      const clients = getClients()
      const profileMap = buildProfileMap(clients.agentProfile?.store.getSnapshot()?.profiles)
      const snap = stateBox.get()
      const room = snap.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      const rawGroup = getRawGroupByNorm(client.store.getSnapshot() ?? null, norm)
      const nowMs = Date.now()
      const incoming = (res.messages ?? []).map(m =>
        normalizeTimelineMessage(m, room, rawGroup, profileMap, nowMs),
      )

      const wasLoadedBefore = loadedMessageRooms.has(norm)
      loadedMessageRooms.add(norm)
      updateTimeline(sessionId, prev => {
        const prevCommitted: LoungeMessage[] = []
        const pendingOptimistic: LoungeMessage[] = []

        // Separate optimistic user bubbles from committed server messages.
        for (const existing of prev.messages) {
          if (existing.optimistic) {
            const matched =
              !isOlder &&
              incoming.some(
                srv =>
                  srv.role === 'user' &&
                  srv.text.trim() === existing.text.trim() &&
                  (srv.attachments?.length ?? 0) === (existing.attachments?.length ?? 0),
              )
            if (!matched) pendingOptimistic.push(existing)
          } else {
            prevCommitted.push(existing)
          }
        }

        const prevMinCommittedSeq = prevCommitted.reduce<number | null>(
          (min, m) => (min === null ? m.seq : Math.min(min, m.seq)),
          null,
        )
        const incomingMinSeq = incoming.reduce<number | null>(
          (min, m) => (min === null ? m.seq : Math.min(min, m.seq)),
          null,
        )
        const prevBelowIncoming =
          incomingMinSeq !== null ? prevCommitted.filter(m => m.seq < incomingMinSeq) : []
        const prevAtOrAboveIncoming =
          incomingMinSeq !== null
            ? prevCommitted.filter(m => m.seq >= incomingMinSeq)
            : prevCommitted
        const maxBelowSeq = prevBelowIncoming.reduce<number | null>(
          (max, m) => (max === null ? m.seq : Math.max(max, m.seq)),
          null,
        )
        // R3-P2-01: Only IDs from prior confirmed contiguous history pages prove continuity across
        // non-consecutive event seqs — freshly arrived SSE messages (`>= incomingMinSeq`) NEVER
        // bridge a gap between stale `prevBelowIncoming` and `incoming`!
        const priorConfirmedIds = historyConfirmedIdsByRoom.get(norm)
        const hasPrevConfirmedHistory = Boolean(priorConfirmedIds && priorConfirmedIds.size > 0)
        const overlapsPriorConfirmedHistory =
          hasPrevConfirmedHistory && incoming.some(m => priorConfirmedIds!.has(m.id))

        // R2-P2-02 & R3-P2-01: If >1 page of new messages arrived while hidden/disconnected so
        // `prevBelowIncoming` is strictly below `incomingMinSeq - 1` without overlapping prior
        // confirmed history, drop stale pre-gap messages (keeping any live SSE messages >= incomingMinSeq),
        // bump `historyResetGenByRoom` to invalidate in-flight older-page fetches, and adopt the
        // fresh contiguous page's `hasMore`/`nextBeforeSeq` cursor.
        const hasNonOverlappingForwardGap =
          !isOlder &&
          wasLoadedBefore &&
          prevBelowIncoming.length > 0 &&
          incomingMinSeq !== null &&
          maxBelowSeq !== null &&
          maxBelowSeq < incomingMinSeq - 1 &&
          !overlapsPriorConfirmedHistory

        if (hasNonOverlappingForwardGap) {
          historyResetGenByRoom.set(norm, (historyResetGenByRoom.get(norm) ?? 0) + 1)
        }

        const mergedById = new Map<string, LoungeMessage>()
        const keptPrev = hasNonOverlappingForwardGap ? prevAtOrAboveIncoming : prevCommitted
        for (const existing of keptPrev) {
          mergedById.set(existing.id, existing)
        }
        for (const msg of incoming) {
          mergedById.set(msg.id, msg)
        }

        const nextConfirmedIds = new Set<string>()
        if (!hasNonOverlappingForwardGap && priorConfirmedIds) {
          for (const id of priorConfirmedIds) {
            if (mergedById.has(id)) nextConfirmedIds.add(id)
          }
        }
        for (const msg of incoming) {
          nextConfirmedIds.add(msg.id)
        }
        historyConfirmedIdsByRoom.set(norm, nextConfirmedIds)

        const nextBeforeFromRes = res.nextBeforeSeq ?? null
        // R4-P2-02: Only preserve an earlier cursor when this room previously confirmed real history
        // messages (`hasPrevConfirmedHistory`). An initially-empty room (`hasMore: false`, 0 confirmed
        // IDs) that receives a live SSE message before reactivation `getMessages` resolves MUST adopt
        // the incoming page's `hasMore`/`nextBeforeSeq` cursor so `loadEarlierMessages` works.
        const keepEarlierCursor =
          !isOlder &&
          !hasNonOverlappingForwardGap &&
          wasLoadedBefore &&
          hasPrevConfirmedHistory &&
          prevMinCommittedSeq !== null &&
          ((nextBeforeFromRes !== null && prevMinCommittedSeq < nextBeforeFromRes) ||
            (!prev.hasMore && Boolean(res.hasMore)))

        const nextMessages = sortTimelineMessages([...mergedById.values(), ...pendingOptimistic])
        // B-P2-03 & R2-P2-04: prune orphaned/stale liveDrafts when refreshing latest history (e.g. after reconnect)
        // if the room is idle or a newly committed assistant reply supersedes a non-active draft.
        // Never prune the draft belonging to the currently active attempt (`activeAttemptId`).
        let nextLiveDrafts = prev.liveDrafts
        if (!isOlder && prev.liveDrafts.length > 0) {
          const roomRelayIdle = !room || !isRoomRelayActive(room.relay)
          if (roomRelayIdle) {
            nextLiveDrafts = []
          } else {
            const activeAttemptId = room.relay.activeAttemptId?.trim() || null
            nextLiveDrafts = prev.liveDrafts.filter(draft => {
              if (draft.ended) return false
              if (activeAttemptId && draft.attemptId === activeAttemptId) {
                return true
              }
              const superseded = incoming.some(
                msg =>
                  msg.role === 'assistant' &&
                  msg.speaker?.agentId === draft.agentId &&
                  msg.createdAt >= draft.startedAt - 2000,
              )
              return !superseded
            })
          }
        }
        const hasNewerError = (timelineErrorGenByRoom.get(norm) ?? 0) !== startErrorGen
        const hasNewerStreamError = (prev.streamErrorSeq ?? 0) > startStreamErrorSeq
        return {
          ...prev,
          messages: nextMessages,
          liveDrafts: nextLiveDrafts,
          hasMore: keepEarlierCursor ? prev.hasMore : Boolean(res.hasMore),
          nextBeforeSeq: keepEarlierCursor ? prev.nextBeforeSeq : nextBeforeFromRes,
          loading: false,
          loadingOlder: false,
          // R3-B-P2-04 & R5-A-P2-02: explicit recovery refresh clears stale streamError as well as history error,
          // while background backfill or a delayed loadMessages never wipes a newer in-flight send/SSE error.
          streamError:
            isOlder || isBackground || hasNewerError || hasNewerStreamError
              ? prev.streamError
              : null,
          error: hasNewerError ? prev.error : null,
        }
      })
    } catch (err) {
      if (
        disposed ||
        serviceGeneration !== startServiceGen ||
        (roomDeleteGenByRoom.get(norm) ?? 0) !== startDeleteGen ||
        (isOlder && (historyResetGenByRoom.get(norm) ?? 0) !== startHistoryResetGen)
      ) {
        return
      }
      if (startedAfterHandshake) {
        const liveEntry = retainedRooms.get(norm)
        if (
          liveEntry &&
          liveEntry.subGen === startedAfterSubGen &&
          liveEntry.handshakeGen === startedAfterHandshakeGen
        ) {
          liveEntry.needsPostHandshakeCatchup = true
        }
      }
      timelineErrorGenByRoom.set(norm, (timelineErrorGenByRoom.get(norm) ?? 0) + 1)
      updateTimeline(sessionId, prev => ({
        ...prev,
        loading: false,
        loadingOlder: false,
        error: err instanceof Error ? err.message : String(err),
      }))
      throw err
    }
  }

  const handleRoomStreamEvent = (
    sessionId: string,
    event: ApsisGroupRoomStreamEventLike,
    eventServiceGen?: number,
  ): void => {
    if (disposed) return
    if (eventServiceGen !== undefined && serviceGeneration !== eventServiceGen) return
    const norm = normalizeApsisSessionId(event.sessionId || sessionId)
    if (!norm) return
    const startServiceGen = eventServiceGen ?? serviceGeneration

    const clients = getClients()
    const groupSnap = clients.groupChat?.store.getSnapshot() ?? null
    const profileMap = buildProfileMap(clients.agentProfile?.store.getSnapshot()?.profiles)
    const snap = stateBox.get()
    const room = snap.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    const rawGroup = getRawGroupByNorm(groupSnap, norm)

    // R4-B-P2-03 & R2-P2-01: Mark SSE handshake complete & bump handshakeGen on the first non-delete frame.
    const retainedEntryForHandshake = retainedRooms.get(norm)
    if (event.type !== 'room_deleted' && retainedEntryForHandshake) {
      if (!retainedEntryForHandshake.handshakeCompleted) {
        retainedEntryForHandshake.handshakeCompleted = true
        retainedEntryForHandshake.handshakeGen += 1
      }
    }

    // After a stream disconnect/reconnect or a fresh SSE handshake, backfill latest messages automatically to close gaps.
    // R2-P2-01: If a retained stream still has `needsPostHandshakeCatchup` set (and no hydration is
    // currently awaiting its own post-handshake catch-up), run a post-handshake `loadMessages` now.
    // R2-P2-02 & R3-B-P2-03: preserve backfill flag if the reload fails so a later event/retry recovers.
    const wantsPostHandshakeCatchupNow = Boolean(
      retainedEntryForHandshake?.needsPostHandshakeCatchup && !inFlightHydrations.has(norm),
    )
    if (
      event.type !== 'room_deleted' &&
      event.type !== 'error' &&
      (needsBackfillRooms.has(norm) ||
        pendingHandshakeBackfillRooms.has(norm) ||
        wantsPostHandshakeCatchupNow)
    ) {
      const fromHandshake = pendingHandshakeBackfillRooms.has(norm)
      const fromReconnect = needsBackfillRooms.has(norm)
      needsBackfillRooms.delete(norm)
      pendingHandshakeBackfillRooms.delete(norm)
      const deleteGenAtTrigger = roomDeleteGenByRoom.get(norm) ?? 0
      void loadMessages(sessionId, { background: true }).catch(() => {
        if (
          !disposed &&
          serviceGeneration === startServiceGen &&
          (roomDeleteGenByRoom.get(norm) ?? 0) === deleteGenAtTrigger
        ) {
          if (fromHandshake) pendingHandshakeBackfillRooms.add(norm)
          if (fromReconnect) needsBackfillRooms.add(norm)
        }
      })
    }

    const maybeReapIdleStreamAfterEvent = (): void => {
      const entry = retainedRooms.get(norm)
      if (!entry || entry.unsub === null) return
      if (entry.ephemeral && !isRoomKeptAlive(norm)) {
        if (isRoomBusy(norm)) {
          entry.ephemeralSawActivity = true
          scheduleEphemeralStreamCleanup(norm, entry)
        } else if (entry.ephemeralSawActivity) {
          disconnectRoomStream(norm, { removeEntry: true })
          reconcileRetainedRooms()
          syncState()
        } else {
          scheduleEphemeralStreamCleanup(norm, entry)
        }
        return
      }
      if (entry.refCount > 0 && entry.activeRefCount === 0 && !isFocusRoom(norm)) {
        reconcileStreamSubscriptions()
      }
    }

    switch (event.type) {
      case 'relay_phase': {
        relayOverrides.set(norm, { relay: event.relay, baseRevision: groupSnap?.revision })
        const phase = normalizePhase(event.relay)
        updateTimeline(sessionId, prev => ({
          ...prev,
          streamConnected: true,
          streamDisconnected: false,
          streamClosed: false,
          // R4-A-P2-01: Preserve real business `streamError` across trailing `relay_phase` idle frames
          // until explicit refresh recovery, user dismiss, new message send, or active streaming resumes.
          relaySyncSeq: ++relaySyncSeq,
          // B-P2-03: returning to idle with no active attempt clears all stale liveDrafts (even if stream_end was missed).
          liveDrafts: phase === 'idle' && !event.relay.activeAttemptId ? [] : prev.liveDrafts,
        }))
        maybeReapIdleStreamAfterEvent()
        return
      }

      case 'stream_start': {
        const retainedEntry = retainedRooms.get(norm)
        if (retainedEntry?.ephemeral) {
          retainedEntry.ephemeralSawActivity = true
          scheduleEphemeralStreamCleanup(norm, retainedEntry)
        }
        const prof = profileMap.get(event.agentId)
        const activeMember = room?.members.find(m => m.agentId === event.agentId)
        const accentColor =
          prof?.accentColor ??
          activeMember?.accentColor ??
          (event.accentColor ? normalizeHexColor(event.accentColor) : null) ??
          fallbackAccentForAgent(event.agentId)
        const avatar = prof?.avatar ?? activeMember?.avatar ?? event.avatar
        const displayName =
          prof?.displayName ?? activeMember?.displayName ?? event.displayName ?? event.agentId

        const draft: LoungeLiveDraft = {
          attemptId: event.attemptId,
          sessionId,
          agentId: event.agentId,
          displayName,
          accentColor,
          ...(avatar ? { avatar } : {}),
          relayHop: typeof event.relayHop === 'number' ? event.relayHop : 1,
          text: '',
          reasoning: '',
          startedAt: Date.now(),
        }

        updateTimeline(sessionId, prev => {
          const rest = prev.liveDrafts.filter(d => d.attemptId !== event.attemptId)
          return {
            ...prev,
            streamConnected: true,
            streamDisconnected: false,
            streamClosed: false,
            streamError: null,
            liveDrafts: [...rest, draft],
          }
        })
        return
      }

      case 'stream_delta': {
        const retainedEntry = retainedRooms.get(norm)
        if (retainedEntry?.ephemeral) {
          retainedEntry.ephemeralSawActivity = true
          scheduleEphemeralStreamCleanup(norm, retainedEntry)
        }
        updateTimeline(sessionId, prev => {
          const idx = prev.liveDrafts.findIndex(d => d.attemptId === event.attemptId)
          if (idx === -1) {
            const prof = profileMap.get(event.agentId)
            const activeMember = room?.members.find(m => m.agentId === event.agentId)
            const created: LoungeLiveDraft = {
              attemptId: event.attemptId,
              sessionId,
              agentId: event.agentId,
              displayName: prof?.displayName ?? activeMember?.displayName ?? event.agentId,
              accentColor:
                prof?.accentColor ??
                activeMember?.accentColor ??
                fallbackAccentForAgent(event.agentId),
              ...(prof?.avatar ?? activeMember?.avatar
                ? { avatar: prof?.avatar ?? activeMember?.avatar }
                : {}),
              relayHop: 1,
              text: event.deltaText ?? '',
              reasoning: event.deltaReasoning ?? '',
              startedAt: Date.now(),
            }
            return {
              ...prev,
              streamConnected: true,
              streamDisconnected: false,
              streamClosed: false,
              liveDrafts: [...prev.liveDrafts, created],
            }
          }
          const target = prev.liveDrafts[idx]!
          if (target.agentId !== event.agentId) {
            // Strict attemptId + agentId invariant: never cross-attribute deltas.
            return prev
          }
          const updated: LoungeLiveDraft = {
            ...target,
            text: event.deltaText ? `${target.text}${event.deltaText}` : target.text,
            reasoning: event.deltaReasoning
              ? `${target.reasoning}${event.deltaReasoning}`
              : target.reasoning,
          }
          const nextDrafts = [...prev.liveDrafts]
          nextDrafts[idx] = updated
          return {
            ...prev,
            streamConnected: true,
            streamDisconnected: false,
            streamClosed: false,
            liveDrafts: nextDrafts,
          }
        })
        return
      }

      case 'stream_end': {
        updateTimeline(sessionId, prev => {
          const nextDrafts = prev.liveDrafts
            .map(d =>
              d.attemptId === event.attemptId && d.agentId === event.agentId
                ? { ...d, ended: true, ...(event.interrupted ? { interrupted: true } : {}) }
                : d,
            )
            .filter(d => !(d.ended && d.text.length === 0 && d.reasoning.length === 0))
          return {
            ...prev,
            streamConnected: true,
            streamDisconnected: false,
            streamClosed: false,
            liveDrafts: nextDrafts,
          }
        })
        return
      }

      case 'message_committed': {
        if (event.relay) {
          relayOverrides.set(norm, { relay: event.relay, baseRevision: groupSnap?.revision })
        }
        const committed = normalizeTimelineMessage(
          event.message,
          room,
          rawGroup,
          profileMap,
          Date.now(),
        )
        updateTimeline(sessionId, prev => {
          let nextMessages = [...prev.messages]
          if (committed.role === 'user') {
            // Reconcile against the earliest matching optimistic user message.
            const optIdx = nextMessages.findIndex(
              m =>
                m.optimistic &&
                m.role === 'user' &&
                m.text.trim() === committed.text.trim() &&
                (m.attachments?.length ?? 0) === (committed.attachments?.length ?? 0),
            )
            if (optIdx !== -1) {
              nextMessages.splice(optIdx, 1)
            }
          }
          const existingIdx = nextMessages.findIndex(m => m.id === committed.id)
          if (existingIdx !== -1) {
            nextMessages[existingIdx] = committed
          } else {
            nextMessages.push(committed)
          }
          nextMessages = [...sortTimelineMessages(nextMessages)]

          let nextDrafts = prev.liveDrafts
          if (committed.role === 'assistant' && committed.speaker?.agentId) {
            const speakerId = committed.speaker.agentId
            const endedIdx = nextDrafts.findIndex(d => d.agentId === speakerId && d.ended)
            if (endedIdx !== -1) {
              nextDrafts = nextDrafts.filter((_, i) => i !== endedIdx)
            } else {
              const anyIdx = nextDrafts.findIndex(d => d.agentId === speakerId)
              if (anyIdx !== -1) {
                nextDrafts = nextDrafts.filter((_, i) => i !== anyIdx)
              }
            }
          }

          return {
            ...prev,
            streamConnected: true,
            streamDisconnected: false,
            streamClosed: false,
            streamError: committed.speaker?.error ? prev.streamError : null,
            ...(event.relay ? { relaySyncSeq: ++relaySyncSeq } : {}),
            messages: nextMessages,
            liveDrafts: nextDrafts,
          }
        })
        maybeReapIdleStreamAfterEvent()
        return
      }

      case 'compacted': {
        if (event.relay) {
          relayOverrides.set(norm, { relay: event.relay, baseRevision: groupSnap?.revision })
        }
        if (event.message) {
          const compMsg = normalizeTimelineMessage(
            event.message,
            room,
            rawGroup,
            profileMap,
            Date.now(),
          )
          updateTimeline(sessionId, prev => {
            const filtered = prev.messages.filter(m => m.id !== compMsg.id)
            return {
              ...prev,
              ...(event.relay ? { relaySyncSeq: ++relaySyncSeq } : {}),
              messages: sortTimelineMessages([...filtered, compMsg]),
            }
          })
        } else if (event.relay) {
          updateTimeline(sessionId, prev => ({
            ...prev,
            relaySyncSeq: ++relaySyncSeq,
          }))
        }
        void loadMessages(sessionId).catch(() => {
          if (!disposed && serviceGeneration === startServiceGen) {
            needsBackfillRooms.add(norm)
          }
        })
        maybeReapIdleStreamAfterEvent()
        return
      }

      case 'roster_updated': {
        if (event.group) {
          roomOverrides.set(norm, { view: event.group, baseRevision: groupSnap?.revision })
        }
        syncState()
        return
      }

      case 'room_deleted': {
        disconnectRoomStream(norm, { removeEntry: true })
        inFlightHydrations.delete(norm)
        inFlightSendsByRoom.delete(norm)
        latestLoadSeqByRoom.delete(norm)
        appliedLatestLoadSeqByRoom.delete(norm)
        historyResetGenByRoom.delete(norm)
        historyConfirmedIdsByRoom.delete(norm)
        lastUpstreamRoomSigByNorm.delete(norm)
        failedHydrateRooms.delete(norm)
        timelines.delete(norm)
        relayOverrides.delete(norm)
        roomOverrides.delete(norm)
        lastAuthoritativeGroupsByNorm.delete(norm)
        pendingCreatedRooms.delete(norm)
        loadedMessageRooms.delete(norm)
        needsBackfillRooms.delete(norm)
        pendingHandshakeBackfillRooms.delete(norm)
        updateQueues.delete(norm)
        pendingUpdatesByRoom.delete(norm)
        updateSeqByRoom.delete(norm)
        appliedUpdateSeqByRoom.delete(norm)
        roomDeleteGenByRoom.set(norm, (roomDeleteGenByRoom.get(norm) ?? 0) + 1)
        let nextAutoRoomId: string | null = null
        if (activeRoomId && normalizeApsisSessionId(activeRoomId) === norm) {
          selectGen += 1
          const remaining = stateBox
            .get()
            .rooms.filter(r => normalizeApsisSessionId(r.sessionId) !== norm)
          const archiveSet = pendingDeleteArchiveSets.get(norm) ?? null
          nextAutoRoomId =
            remaining.find(r => !isLoungeRoomArchived(r.sessionId, archiveSet))?.sessionId ??
            remaining[0]?.sessionId ??
            null
          activeRoomId = nextAutoRoomId
        }
        syncState()
        if (!disposed && nextAutoRoomId) {
          void api.selectRoom(nextAutoRoomId).catch(() => {})
        }
        return
      }

      case 'error': {
        // R2-P2-05 & R3-B-P2-04: capture optional `code`, `agentId`, and `retryOfMessageId` from room SSE error events
        // so pending retry UI immediately unlocks if a retry fails or is cancelled pre-start.
        // User-initiated cancellation (`APSIS_GROUP_RETRY_CANCELLED`) does NOT stick a persistent danger `streamError`.
        const extra = event as {
          readonly code?: unknown
          readonly agentId?: unknown
          readonly retryOfMessageId?: unknown
        }
        const code = typeof extra.code === 'string' && extra.code.trim() ? extra.code.trim() : undefined
        const agentId =
          typeof extra.agentId === 'string' && extra.agentId.trim() ? extra.agentId.trim() : undefined
        const retryOfMessageId =
          typeof extra.retryOfMessageId === 'string' && extra.retryOfMessageId.trim()
            ? extra.retryOfMessageId.trim()
            : undefined
        const errorRecord = {
          seq: ++streamErrorSeq,
          ...(code ? { code } : {}),
          message: event.message,
          ...(agentId ? { agentId } : {}),
          ...(retryOfMessageId ? { retryOfMessageId } : {}),
        }
        const isCancelledRetry = code === 'APSIS_GROUP_RETRY_CANCELLED'
        if (!isCancelledRetry) {
          // R5-A-P2-02: Bump per-room error generation so an already-in-flight `loadMessages`
          // cannot wipe this newer SSE business error upon resolving.
          timelineErrorGenByRoom.set(norm, (timelineErrorGenByRoom.get(norm) ?? 0) + 1)
        }
        updateTimeline(sessionId, prev => ({
          ...prev,
          streamError: isCancelledRetry ? prev.streamError : event.message,
          ...(isCancelledRetry ? {} : { streamErrorSeq: errorRecord.seq }),
          recentStreamErrors: [...(prev.recentStreamErrors ?? []).slice(-19), errorRecord],
        }))
        return
      }
    }
  }

  const bindRoomStream = (
    sessionId: string | null,
    bindOpts?: { readonly ephemeral?: boolean },
  ): void => {
    if (disposed) {
      disconnectAllRoomStreams()
      return
    }
    const client = getClients().groupChat
    const nextNorm = sessionId ? normalizeApsisSessionId(sessionId) : ''
    if (!client || !sessionId || !nextNorm) {
      return
    }
    const existingEntry = retainedRooms.get(nextNorm)
    if (existingEntry && existingEntry.unsub !== null) {
      existingEntry.sessionId = sessionId
      if (!bindOpts?.ephemeral || isRoomKeptAlive(nextNorm)) {
        existingEntry.ephemeral = false
        clearEphemeralTimer(existingEntry)
      }
      return
    }
    if (typeof client.subscribeRoomStream !== 'function') {
      return
    }
    const isEphemeral = Boolean(bindOpts?.ephemeral) && !isRoomKeptAlive(nextNorm)
    const entry: RetainedRoomStream = existingEntry ?? {
      sessionId,
      refCount: 0,
      activeRefCount: 0,
      lastActivatedSeq: 0,
      unsub: null,
      handshakeCompleted: false,
      handshakeGen: 0,
      needsPostHandshakeCatchup: false,
      subGen: 0,
      ephemeral: isEphemeral,
      ephemeralSawActivity: false,
      ephemeralTimer: null,
    }
    entry.sessionId = sessionId
    entry.handshakeCompleted = false
    // R2-P2-01: Arm post-handshake catch-up for retained room streams until a refresh STARTS after handshake completes.
    entry.needsPostHandshakeCatchup = entry.refCount > 0
    entry.ephemeral = isEphemeral
    entry.ephemeralSawActivity = false
    if (!isEphemeral) {
      clearEphemeralTimer(entry)
    }
    const mySubGen = ++entry.subGen
    const myServiceGen = serviceGeneration
    if (!existingEntry) {
      retainedRooms.set(nextNorm, entry)
    }
    const existingTimeline = timelines.get(nextNorm)
    if (existingTimeline && (existingTimeline.streamClosed || existingTimeline.streamDisconnected)) {
      timelines.set(nextNorm, {
        ...existingTimeline,
        streamClosed: false,
        streamDisconnected: false,
      })
      syncState()
    }
    const unsub = client.subscribeRoomStream(
      sessionId,
      event => {
        const liveEntry = retainedRooms.get(nextNorm)
        if (
          disposed ||
          serviceGeneration !== myServiceGen ||
          liveEntry !== entry ||
          liveEntry.subGen !== mySubGen
        ) {
          return
        }
        handleRoomStreamEvent(sessionId, event, myServiceGen)
      },
      {
        onError: err => {
          const liveEntry = retainedRooms.get(nextNorm)
          if (
            disposed ||
            serviceGeneration !== myServiceGen ||
            liveEntry !== entry ||
            liveEntry.subGen !== mySubGen
          ) {
            return
          }
          liveEntry.handshakeCompleted = false
          if (liveEntry.refCount > 0) {
            liveEntry.needsPostHandshakeCatchup = true
          }
          if (loadedMessageRooms.has(nextNorm)) {
            needsBackfillRooms.add(nextNorm)
          }
          if (isGroupStreamClosedError(err)) {
            // Terminal closure (`EventSource.CLOSED`): tear down dead subscription while preserving refCount.
            disconnectRoomStream(nextNorm)
            updateTimeline(sessionId, prev => ({
              ...prev,
              streamConnected: false,
              streamDisconnected: false,
              streamClosed: true,
            }))
            return
          }
          updateTimeline(sessionId, prev => ({
            ...prev,
            streamConnected: false,
            streamDisconnected: true,
            streamClosed: false,
          }))
        },
      },
    )
    if (
      disposed ||
      serviceGeneration !== myServiceGen ||
      retainedRooms.get(nextNorm) !== entry ||
      entry.subGen !== mySubGen
    ) {
      unsub()
      return
    }
    entry.unsub = unsub
    if (entry.ephemeral) {
      scheduleEphemeralStreamCleanup(nextNorm, entry)
    }
  }

  /**
   * UX6-P1-02, UX6-P1-04 & R2-P1-02: Reconciles live SSE socket ownership across Focus + all
   * retained rooms against the unified global budget (`MAX_CONCURRENT_LOUNGE_SSE = 3`),
   * independently of `inFlightHydrations`:
   * - Evicts lower-priority / idle hidden / over-budget rooms FIRST so live SSE never exceeds 3.
   * - Immediately attaches SSE for any in-budget loaded room even while a prior `getMessages`
   *   hydration is in flight.
   */
  const reconcileStreamSubscriptions = (opts?: {
    readonly skipBindNorm?: string
    readonly allowClosedNorm?: string
    readonly ephemeralNorm?: string
  }): void => {
    if (disposed) return
    const client = getClients().groupChat
    if (!client) return
    const rooms = stateBox.get().rooms
    const allowedLiveNorms = computeAllowedLiveStreamNorms(
      opts?.allowClosedNorm || opts?.ephemeralNorm
        ? {
            ...(opts.allowClosedNorm ? { allowClosedNorm: opts.allowClosedNorm } : {}),
            ...(opts.ephemeralNorm ? { ephemeralNorm: opts.ephemeralNorm } : {}),
          }
        : undefined,
    )
    let disconnectedAny = false

    // Pass 1: Disconnect any open stream outside the global SSE budget BEFORE opening new ones.
    for (const [norm, entry] of [...retainedRooms.entries()]) {
      if (entry.unsub === null) continue
      if (allowedLiveNorms.has(norm)) continue
      if (entry.refCount > 0) {
        disconnectRoomStream(norm, { removeEntry: false })
        disconnectedAny = true
      } else if (isFocusRoom(norm)) {
        disconnectRoomStream(norm, { removeEntry: false })
        disconnectedAny = true
      } else {
        disconnectRoomStream(norm, { removeEntry: true })
        disconnectedAny = true
      }
    }

    // Pass 2: Attach SSE for every in-budget loaded room (independent of `inFlightHydrations`).
    if (typeof client.subscribeRoomStream === 'function') {
      for (const norm of allowedLiveNorms) {
        if (opts?.skipBindNorm && norm === opts.skipBindNorm) continue
        const entry = retainedRooms.get(norm)
        if (entry && entry.unsub !== null) continue
        if ((!entry || entry.refCount <= 0) && !isFocusRoom(norm)) continue
        const tl = timelines.get(norm)
        if (opts?.allowClosedNorm !== norm && tl?.streamClosed) continue
        const room = rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
        if (!room || room.state === 'indexed') continue
        bindRoomStream(room.sessionId)
        if (
          hasRoomStream(norm) &&
          !isHandshakeCompleted(norm) &&
          (inFlightHydrations.has(norm) ||
            (loadedMessageRooms.has(norm) && !needsBackfillRooms.has(norm)))
        ) {
          pendingHandshakeBackfillRooms.add(norm)
        }
      }
    }

    if (disconnectedAny) {
      syncState()
    }
  }

  const hydrateRetainedRoom = async (
    sessionId: string,
    norm: string,
    opts?: { readonly forceRefresh?: boolean; readonly background?: boolean },
  ): Promise<void> => {
    if (disposed) return
    // UX6-P1-03: `forceRefresh` controls refresh strategy only and NEVER bypasses `isRoomKeptAlive`.
    if (!isRoomKeptAlive(norm)) return
    const wantsInitialOrCatchupWhileVisible =
      isRoomActiveRetained(norm) && (!loadedMessageRooms.has(norm) || needsBackfillRooms.has(norm))
    if (!opts?.forceRefresh && !shouldRoomHaveLiveStream(norm) && !wantsInitialOrCatchupWhileVisible) {
      return
    }
    if (!opts?.forceRefresh && inFlightHydrations.has(norm)) return
    const client = getClients().groupChat
    if (!client) return

    const myToken = ++hydrationTokenSeq
    inFlightHydrations.set(norm, myToken)
    failedHydrateRooms.delete(norm)
    const startDeleteGen = roomDeleteGenByRoom.get(norm) ?? 0
    const startServiceGen = serviceGeneration
    try {
      const currentRoom = stateBox
        .get()
        .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!currentRoom && !opts?.forceRefresh) {
        return
      }
      const targetId = currentRoom?.sessionId ?? sessionId
      if (currentRoom?.state === 'indexed') {
        if ((timelines.get(norm)?.messages.length ?? 0) === 0 && !opts?.background) {
          updateTimeline(targetId, prev => ({
            ...prev,
            loading: true,
            error: null,
          }))
        }
        try {
          await api.openRoom(targetId)
        } catch (err) {
          if (
            !disposed &&
            serviceGeneration === startServiceGen &&
            (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen &&
            isRoomKeptAlive(norm)
          ) {
            failedHydrateRooms.add(norm)
            updateTimeline(targetId, prev => ({
              ...prev,
              loading: false,
              error: err instanceof Error ? err.message : String(err),
            }))
          }
          if (opts?.forceRefresh) throw err
          return
        }
      }

      if (
        disposed ||
        serviceGeneration !== startServiceGen ||
        (roomDeleteGenByRoom.get(norm) ?? 0) !== startDeleteGen ||
        !isRoomKeptAlive(norm)
      ) {
        return
      }

      const forceRefresh = Boolean(opts?.forceRefresh)
      const wantStream = shouldRoomHaveLiveStream(
        norm,
        undefined,
        forceRefresh ? { allowClosedNorm: norm } : undefined,
      )
      const alreadySubscribed = hasRoomStream(norm)
      const existingTimeline = timelines.get(norm)
      const streamNeedsRebind =
        !alreadySubscribed ||
        Boolean(existingTimeline?.streamClosed || existingTimeline?.streamDisconnected)
      if (forceRefresh && streamNeedsRebind) {
        disconnectRoomStream(norm)
      }
      const shouldBackfill =
        forceRefresh ||
        !loadedMessageRooms.has(norm) ||
        needsBackfillRooms.has(norm) ||
        (wantStream && !alreadySubscribed)
      needsBackfillRooms.delete(norm)
      if (wantStream) {
        reconcileStreamSubscriptions({
          skipBindNorm: norm,
          ...(forceRefresh ? { allowClosedNorm: norm } : {}),
        })
        bindRoomStream(targetId)
      }
      if (shouldBackfill) {
        const silentBackground = Boolean(opts?.background) && loadedMessageRooms.has(norm)
        try {
          await loadMessages(targetId, silentBackground ? { background: true } : undefined)
        } catch (err) {
          if (
            !disposed &&
            serviceGeneration === startServiceGen &&
            (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen
          ) {
            needsBackfillRooms.add(norm)
            failedHydrateRooms.add(norm)
          }
          if (forceRefresh) throw err
          return
        }
        if (
          !disposed &&
          serviceGeneration === startServiceGen &&
          (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen &&
          hasRoomStream(norm)
        ) {
          const liveEntry = retainedRooms.get(norm)
          if (liveEntry && !liveEntry.handshakeCompleted) {
            pendingHandshakeBackfillRooms.add(norm)
          } else if (liveEntry && liveEntry.handshakeCompleted && liveEntry.needsPostHandshakeCatchup) {
            // R2-P2-01: SSE handshake completed while our pre-handshake `loadMessages` snapshot was in flight;
            // immediately run one post-handshake refresh so messages committed in the gap are never missed!
            try {
              await loadMessages(targetId, { background: true })
            } catch {
              if (
                !disposed &&
                serviceGeneration === startServiceGen &&
                (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen
              ) {
                needsBackfillRooms.add(norm)
              }
            }
          }
        }
      }
    } finally {
      if (inFlightHydrations.get(norm) === myToken) {
        inFlightHydrations.delete(norm)
      }
      // UX6-P1-02 & R2-P2-01: Re-check current retention, SSE budget, and post-handshake catch-up
      // after in-flight hydration settles.
      if (!disposed && serviceGeneration === startServiceGen) {
        reconcileStreamSubscriptions()
        const liveEntry = retainedRooms.get(norm)
        const needsPostHandshakeNow = Boolean(
          liveEntry &&
            liveEntry.unsub !== null &&
            liveEntry.handshakeCompleted &&
            liveEntry.needsPostHandshakeCatchup,
        )
        if (
          liveEntry &&
          liveEntry.refCount > 0 &&
          (shouldRoomHaveLiveStream(norm) || isRoomActiveRetained(norm)) &&
          !inFlightHydrations.has(norm) &&
          !failedHydrateRooms.has(norm) &&
          !timelines.get(norm)?.streamClosed &&
          (needsBackfillRooms.has(norm) || !loadedMessageRooms.has(norm) || needsPostHandshakeNow)
        ) {
          const room = stateBox
            .get()
            .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
          if (room) {
            void hydrateRetainedRoom(room.sessionId, norm, {
              background: loadedMessageRooms.has(norm),
            })
          }
        }
      }
    }
  }

  const reconcileRetainedRooms = (): void => {
    if (disposed) return
    const client = getClients().groupChat
    if (!client) return
    reconcileStreamSubscriptions()
    const rooms = stateBox.get().rooms
    const allowedLiveNorms = computeAllowedLiveStreamNorms()
    for (const [norm, entry] of [...retainedRooms.entries()]) {
      if (entry.refCount <= 0) continue
      const inBudget = shouldRoomHaveLiveStream(norm, allowedLiveNorms)
      const isVisible = entry.activeRefCount > 0
      if (!inBudget && !isVisible) continue
      if (inFlightHydrations.has(norm) || failedHydrateRooms.has(norm)) continue
      const room = rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!room) continue
      const tl = timelines.get(norm)
      if (tl?.streamClosed) continue
      const needsWake = room.state === 'indexed' && entry.unsub === null && (inBudget || !loadedMessageRooms.has(norm))
      const needsStream = inBudget && entry.unsub === null && typeof client.subscribeRoomStream === 'function'
      const needsLoad = !loadedMessageRooms.has(norm) || needsBackfillRooms.has(norm)
      if (needsWake || needsStream || needsLoad) {
        void hydrateRetainedRoom(room.sessionId, norm, {
          background: loadedMessageRooms.has(norm),
        })
      }
    }
  }

  // Dynamic Cordis service rebinding (handles hot-disable & late mount smoothly).
  type DynamicSubEntry = { readonly target: unknown; readonly unsub: () => void }
  const dynamicSubs: Partial<
    Record<'groupChat' | 'agentProfile' | 'memory' | 'locale', DynamicSubEntry>
  > = {}

  const bindSub = (
    key: keyof typeof dynamicSubs,
    target: unknown,
    subscribeFn: (() => () => void) | undefined,
    onRebound: () => void,
  ): void => {
    const prev = dynamicSubs[key]
    if (prev?.target === target) return
    prev?.unsub()
    delete dynamicSubs[key]
    if (target && subscribeFn && !disposed) {
      dynamicSubs[key] = { target, unsub: subscribeFn() }
    }
    onRebound()
  }

  const rebindServices = (): void => {
    if (disposed) return
    const clients = getClients()
    const prevGroupClient = dynamicSubs.groupChat?.target
    const hadGroupClient = Boolean(prevGroupClient)
    const hasGroupClient = Boolean(clients.groupChat)
    const groupClientChanged = prevGroupClient !== clients.groupChat
    if (groupClientChanged) {
      serviceGeneration += 1
    }
    const boundServiceGen = serviceGeneration

    // P2-01: Tear down old instance streams & stale caches BEFORE rebinding whenever the groupChat
    // service is hot-disabled OR directly replaced with a new instance (clientA -> clientB without null).
    if (hadGroupClient && groupClientChanged) {
      disconnectAllRoomStreams({ preserveRefCounts: true })
      inFlightHydrations.clear()
      inFlightOpens.clear()
      inFlightSendsByRoom.clear()
      latestLoadSeqByRoom.clear()
      appliedLatestLoadSeqByRoom.clear()
      historyResetGenByRoom.clear()
      historyConfirmedIdsByRoom.clear()
      lastUpstreamRoomSigByNorm.clear()
      failedHydrateRooms.clear()
      relayOverrides.clear()
      roomOverrides.clear()
      lastAuthoritativeGroupsByNorm.clear()
      pendingCreatedRooms.clear()
      timelines.clear()
      loadedMessageRooms.clear()
      needsBackfillRooms.clear()
      pendingHandshakeBackfillRooms.clear()
      lastKnownUpstreamNorms.clear()
      updateQueues.clear()
      pendingUpdatesByRoom.clear()
      updateSeqByRoom.clear()
      appliedUpdateSeqByRoom.clear()
      roomDeleteGenByRoom.clear()
      timelineErrorGenByRoom.clear()
      pendingDeleteArchiveSets.clear()
    }

    bindSub(
      'groupChat',
      clients.groupChat,
      clients.groupChat
        ? () =>
            clients.groupChat!.store.subscribe(() => {
              if (disposed || serviceGeneration !== boundServiceGen) return
              // Reconcile local overrides against authoritative upstream snapshot updates.
              const upstreamSnap = clients.groupChat?.store.getSnapshot()
              const isAuthoritativeUpstream =
                Array.isArray(upstreamSnap?.groups) &&
                upstreamSnap.indexReady !== false &&
                upstreamSnap.persistenceConnected !== false
              if (isAuthoritativeUpstream && upstreamSnap?.groups) {
                const upstreamRev = upstreamSnap.revision
                const liveNorms = new Set(
                  upstreamSnap.groups
                    .map(g => normalizeApsisSessionId(g.sessionId))
                    .filter(Boolean),
                )

                for (const [key, entry] of [...relayOverrides.entries()]) {
                  const isOlderRev =
                    typeof upstreamRev === 'number' &&
                    typeof entry.baseRevision === 'number' &&
                    upstreamRev < entry.baseRevision
                  if (!liveNorms.has(key) || !isOlderRev) {
                    relayOverrides.delete(key)
                  }
                }

                for (const [key, entry] of [...roomOverrides.entries()]) {
                  const isOlderRev =
                    typeof upstreamRev === 'number' &&
                    typeof entry.baseRevision === 'number' &&
                    upstreamRev < entry.baseRevision
                  if (!liveNorms.has(key) || !isOlderRev) {
                    roomOverrides.delete(key)
                  }
                }

                for (const [key, pending] of [...pendingCreatedRooms.entries()]) {
                  if (liveNorms.has(key)) {
                    pendingCreatedRooms.delete(key)
                  } else {
                    pending.snapshotsSeen += 1
                    const revAdvancedPastGrace =
                      typeof upstreamRev === 'number' &&
                      typeof pending.baseRevision === 'number' &&
                      upstreamRev >= pending.baseRevision + 2
                    if (pending.snapshotsSeen >= 2 || revAdvancedPastGrace) {
                      pendingCreatedRooms.delete(key)
                    }
                  }
                }

                for (const g of upstreamSnap.groups) {
                  const norm = normalizeApsisSessionId(g.sessionId)
                  if (!norm) continue
                  const sig = `${g.updatedAt ?? ''}|${String(g.speakerAttributionCount ?? 0)}|${String(g.relay?.activeTurn ?? 0)}|${g.relay?.phase ?? ''}`
                  const prevSig = lastUpstreamRoomSigByNorm.get(norm)
                  lastUpstreamRoomSigByNorm.set(norm, sig)
                  // R2-P1-02 & R3-P2-02: Visible retained rooms without a live SSE stream (due to the global budget)
                  // catch up via background history refresh whenever upstream room activity advances —
                  // including while the initial history fetch is still in flight!
                  const retainedEntry = retainedRooms.get(norm)
                  if (
                    (prevSig !== undefined ? prevSig !== sig : inFlightHydrations.has(norm)) &&
                    retainedEntry &&
                    retainedEntry.activeRefCount > 0 &&
                    retainedEntry.unsub === null
                  ) {
                    needsBackfillRooms.add(norm)
                  }
                }

                let nextAutoRoomFromUpstream: string | null = null
                for (const prevNorm of lastKnownUpstreamNorms) {
                  if (!liveNorms.has(prevNorm) && !pendingCreatedRooms.has(prevNorm)) {
                    disconnectRoomStream(prevNorm, { removeEntry: true })
                    inFlightHydrations.delete(prevNorm)
                    inFlightSendsByRoom.delete(prevNorm)
                    latestLoadSeqByRoom.delete(prevNorm)
                    appliedLatestLoadSeqByRoom.delete(prevNorm)
                    historyResetGenByRoom.delete(prevNorm)
                    historyConfirmedIdsByRoom.delete(prevNorm)
                    lastUpstreamRoomSigByNorm.delete(prevNorm)
                    failedHydrateRooms.delete(prevNorm)
                    timelines.delete(prevNorm)
                    loadedMessageRooms.delete(prevNorm)
                    needsBackfillRooms.delete(prevNorm)
                    pendingHandshakeBackfillRooms.delete(prevNorm)
                    updateQueues.delete(prevNorm)
                    pendingUpdatesByRoom.delete(prevNorm)
                    updateSeqByRoom.delete(prevNorm)
                    appliedUpdateSeqByRoom.delete(prevNorm)
                    roomDeleteGenByRoom.set(prevNorm, (roomDeleteGenByRoom.get(prevNorm) ?? 0) + 1)
                    if (activeRoomId && normalizeApsisSessionId(activeRoomId) === prevNorm) {
                      selectGen += 1
                      const archiveSet = pendingDeleteArchiveSets.get(prevNorm) ?? null
                      nextAutoRoomFromUpstream =
                        upstreamSnap.groups.find(g => !isLoungeRoomArchived(g.sessionId, archiveSet))
                          ?.sessionId ??
                        upstreamSnap.groups[0]?.sessionId ??
                        null
                      activeRoomId = nextAutoRoomFromUpstream
                    }
                  }
                }

                lastKnownUpstreamNorms = liveNorms
                syncState()
                reconcileRetainedRooms()
                if (!disposed && nextAutoRoomFromUpstream) {
                  void api.selectRoom(nextAutoRoomFromUpstream).catch(() => {})
                }
                return
              }
              syncState()
              reconcileRetainedRooms()
            })
        : undefined,
      syncState,
    )
    bindSub(
      'agentProfile',
      clients.agentProfile,
      clients.agentProfile ? () => clients.agentProfile!.store.subscribe(syncState) : undefined,
      syncState,
    )
    bindSub(
      'memory',
      clients.memory,
      clients.memory ? () => clients.memory!.store.subscribe(syncState) : undefined,
      syncState,
    )
    if (!options.localeObservable) {
      const localeService = softService<LocaleServiceLike>(ctx, 'locale')
      bindSub(
        'locale',
        localeService,
        typeof localeService?.subscribe === 'function'
          ? () => localeService.subscribe!(syncLocale)
          : undefined,
        syncLocale,
      )
    }

    if (hadGroupClient && !hasGroupClient) {
      syncState()
    } else if (hasGroupClient && groupClientChanged) {
      failedHydrateRooms.clear()
      lastKnownUpstreamNorms = new Set(
        (clients.groupChat?.store.getSnapshot()?.groups ?? [])
          .map(g => normalizeApsisSessionId(g.sessionId))
          .filter(Boolean),
      )
      for (const g of clients.groupChat?.store.getSnapshot()?.groups ?? []) {
        const norm = normalizeApsisSessionId(g.sessionId)
        if (!norm) continue
        lastUpstreamRoomSigByNorm.set(
          norm,
          `${g.updatedAt ?? ''}|${String(g.speakerAttributionCount ?? 0)}|${String(g.relay?.activeTurn ?? 0)}|${g.relay?.phase ?? ''}`,
        )
      }
      syncState()
      if (activeRoomId) {
        const activeNorm = normalizeApsisSessionId(activeRoomId)
        const activeRoomSummary = stateBox
          .get()
          .rooms.find(r => normalizeApsisSessionId(r.sessionId) === activeNorm)
        if (activeRoomSummary?.state === 'indexed') {
          void api.selectRoom(activeRoomSummary.sessionId).catch(() => {})
        } else {
          bindRoomStream(activeRoomId)
          if (activeNorm && !loadedMessageRooms.has(activeNorm)) {
            void loadMessages(activeRoomId).catch(() => {
              if (!disposed && serviceGeneration === boundServiceGen) {
                needsBackfillRooms.add(activeNorm)
              }
            })
          }
        }
      }
      reconcileRetainedRooms()
      if (!clients.groupChat?.store.getSnapshot()) {
        void clients.groupChat?.refresh?.().catch(() => {})
      }
    }
  }

  rebindServices()
  cleanups.push(() => {
    disconnectAllRoomStreams()
    inFlightHydrations.clear()
    failedHydrateRooms.clear()
    for (const key of Object.keys(dynamicSubs) as (keyof typeof dynamicSubs)[]) {
      dynamicSubs[key]?.unsub()
      delete dynamicSubs[key]
    }
  })

  try {
    const onFn = ctx?.on
    if (typeof onFn === 'function') {
      const disposeServiceEvent = onFn.call(ctx, 'internal/service', () => {
        rebindServices()
      })
      if (typeof disposeServiceEvent === 'function') {
        cleanups.push(disposeServiceEvent)
      }
    }
  } catch {
    // Ignore runtimes where `ctx.on('internal/service')` is unavailable.
  }

  const openRoom = async (sessionId: string): Promise<LoungeRoomSummary> => {
    const norm = normalizeApsisSessionId(sessionId)
    const inflight = inFlightOpens.get(norm)
    if (inflight) return inflight

    const client = requireGroupClient()
    const startServiceGen = serviceGeneration
    const startDeleteGen = roomDeleteGenByRoom.get(norm) ?? 0
    const run = (async (): Promise<LoungeRoomSummary> => {
      const view =
        typeof client.openGroup === 'function'
          ? await client.openGroup(sessionId)
          : typeof client.invokeAction === 'function'
            ? await client.invokeAction<ApsisGroupSessionViewLike>({
                action: 'open_group',
                sessionId,
              })
            : (() => {
                throw new Error('Group chat client does not support openGroup')
              })()

      if (
        disposed ||
        serviceGeneration !== startServiceGen ||
        (roomDeleteGenByRoom.get(norm) ?? 0) !== startDeleteGen
      ) {
        const profileMap = buildProfileMap(getClients().agentProfile?.store.getSnapshot()?.profiles)
        return normalizeRoomSummary(
          view,
          profileMap,
          getClients().memory?.store.getSnapshot() ?? null,
          relayOverrides.get(norm)?.relay,
          stateBox.get().defaultRoutingMode,
          stateBox.get().defaultMaxRelayHops,
        )
      }

      const latestSnap = getClients().groupChat?.store.getSnapshot() ?? null
      roomOverrides.set(norm, { view, baseRevision: latestSnap?.revision })
      syncState()
      const updated = stateBox
        .get()
        .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (updated) return updated
      const profileMap = buildProfileMap(getClients().agentProfile?.store.getSnapshot()?.profiles)
      return normalizeRoomSummary(
        view,
        profileMap,
        getClients().memory?.store.getSnapshot() ?? null,
        relayOverrides.get(norm)?.relay,
        stateBox.get().defaultRoutingMode,
        stateBox.get().defaultMaxRelayHops,
      )
    })()

    inFlightOpens.set(norm, run)
    try {
      return await run
    } finally {
      if (inFlightOpens.get(norm) === run) {
        inFlightOpens.delete(norm)
      }
    }
  }

  const selectRoom = async (
    sessionId: string | null,
    selectOpts?: { readonly forceRefresh?: boolean },
  ): Promise<void> => {
    if (disposed) return
    const gen = ++selectGen
    const startServiceGen = serviceGeneration
    if (!sessionId || !sessionId.trim()) {
      activeRoomId = null
      disconnectUnretainedStreams()
      reconcileStreamSubscriptions()
      syncState()
      return
    }
    const trimmed = sessionId.trim()
    const norm = normalizeApsisSessionId(trimmed)
    activeRoomId = trimmed
    failedHydrateRooms.delete(norm)
    ensureTimeline(trimmed)
    syncState()

    const client = getClients().groupChat
    if (!client) return

    const currentRoom = stateBox
      .get()
      .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    if (currentRoom?.state === 'indexed') {
      try {
        await api.openRoom(trimmed)
      } catch (err) {
        if (disposed || serviceGeneration !== startServiceGen || selectGen !== gen) return
        updateTimeline(trimmed, prev => ({
          ...prev,
          error: err instanceof Error ? err.message : String(err),
        }))
        return
      }
    }

    if (
      disposed ||
      serviceGeneration !== startServiceGen ||
      selectGen !== gen ||
      normalizeApsisSessionId(activeRoomId) !== norm
    ) {
      return
    }
    // Tear down any previous Focus-only (`refCount === 0`) stream and enforce global SSE budget
    // before binding `norm` (R3-P2-03: pass `allowClosedNorm: norm` so selecting/recovering a
    // previously `streamClosed` Focus room evicts an over-budget stream and stays strictly <= 3).
    const alreadySubscribed = hasRoomStream(norm)
    disconnectUnretainedStreams(norm)
    reconcileStreamSubscriptions({ skipBindNorm: norm, allowClosedNorm: norm })
    const forceRefresh = Boolean(selectOpts?.forceRefresh)
    const existingTimeline = timelines.get(norm)
    const streamNeedsRebind =
      !alreadySubscribed ||
      Boolean(existingTimeline?.streamClosed || existingTimeline?.streamDisconnected)
    if (forceRefresh && streamNeedsRebind) {
      disconnectRoomStream(norm)
    }
    const shouldBackfill =
      forceRefresh ||
      !loadedMessageRooms.has(norm) ||
      needsBackfillRooms.has(norm) ||
      !alreadySubscribed
    needsBackfillRooms.delete(norm)
    bindRoomStream(trimmed)
    if (shouldBackfill) {
      try {
        await loadMessages(trimmed)
      } catch (err) {
        if (!disposed && serviceGeneration === startServiceGen) {
          needsBackfillRooms.add(norm)
        }
        throw err
      }
      // R5-B-P2-02: If `loadMessages` returned before the newly bound SSE stream received its
      // initial handshake frame, arm one background handshake reconciliation so replies committed
      // between `get_messages` and EventSource open are never missed.
      if (
        !disposed &&
        serviceGeneration === startServiceGen &&
        hasRoomStream(norm) &&
        !isHandshakeCompleted(norm)
      ) {
        pendingHandshakeBackfillRooms.add(norm)
      }
    }
  }

  const retainRoom = (
    sessionId: string,
    retainOpts?: LoungeRetainRoomOptions,
  ): LoungeRetainRelease => {
    if (disposed) {
      return Object.assign(() => {}, { setActive: () => {} })
    }
    const trimmed = sessionId.trim()
    const norm = normalizeApsisSessionId(trimmed)
    if (!trimmed || !norm) {
      return Object.assign(() => {}, { setActive: () => {} })
    }

    let tokenActive = retainOpts?.active !== false
    const existing = retainedRooms.get(norm)
    const wasUnretained = !existing || existing.refCount === 0
    const entry: RetainedRoomStream = existing ?? {
      sessionId: trimmed,
      refCount: 0,
      activeRefCount: 0,
      lastActivatedSeq: 0,
      unsub: null,
      handshakeCompleted: false,
      handshakeGen: 0,
      needsPostHandshakeCatchup: false,
      subGen: 0,
      ephemeral: false,
      ephemeralSawActivity: false,
      ephemeralTimer: null,
    }
    entry.refCount += 1
    if (tokenActive) {
      entry.activeRefCount += 1
      entry.lastActivatedSeq = ++retainActivateSeq
    }
    entry.sessionId = trimmed
    entry.ephemeral = false
    clearEphemeralTimer(entry)
    if (!existing) {
      retainedRooms.set(norm, entry)
    }
    if (wasUnretained || tokenActive) {
      failedHydrateRooms.delete(norm)
    }
    ensureTimeline(trimmed)
    syncState()

    const triggerActivationHydrate = (): void => {
      if (disposed) return
      // UX6-P1-02 & R2-P1-02: Reconcile SSE ownership & global budget immediately (independent of `inFlightHydrations`).
      reconcileStreamSubscriptions()
      const currentRoom = stateBox
        .get()
        .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!currentRoom || !getClients().groupChat) return
      const inBudget = shouldRoomHaveLiveStream(norm)
      const isVisible = isRoomActiveRetained(norm)
      if (!inBudget && !isVisible) return
      const alreadyLoaded = loadedMessageRooms.has(norm)
      if (
        (currentRoom.state === 'indexed' && (inBudget || !alreadyLoaded)) ||
        (inBudget && !hasRoomStream(norm)) ||
        !alreadyLoaded ||
        needsBackfillRooms.has(norm)
      ) {
        void hydrateRetainedRoom(currentRoom.sessionId, norm, {
          background: alreadyLoaded,
        })
      }
    }

    if (tokenActive || shouldRoomHaveLiveStream(norm)) {
      triggerActivationHydrate()
    }

    let released = false
    const releaseFn = (): void => {
      if (released) return
      released = true
      const wasActive = tokenActive
      tokenActive = false
      if (disposed) return
      const liveEntry = retainedRooms.get(norm)
      if (liveEntry !== entry) return
      liveEntry.refCount = Math.max(0, liveEntry.refCount - 1)
      if (wasActive) {
        liveEntry.activeRefCount = Math.max(0, liveEntry.activeRefCount - 1)
      }
      if (liveEntry.refCount === 0 && !isFocusRoom(norm)) {
        disconnectRoomStream(norm, { removeEntry: true })
        // R3-P2-02: Immediately reassign the freed SSE budget slot to any waiting over-budget visible room.
        reconcileRetainedRooms()
        syncState()
      } else {
        reconcileRetainedRooms()
      }
    }

    const setActive = (nextActive: boolean): void => {
      if (released || disposed) return
      const normalizedNext = Boolean(nextActive)
      if (tokenActive === normalizedNext) return
      tokenActive = normalizedNext
      const liveEntry = retainedRooms.get(norm)
      if (liveEntry !== entry) return
      if (normalizedNext) {
        liveEntry.activeRefCount += 1
        liveEntry.lastActivatedSeq = ++retainActivateSeq
        failedHydrateRooms.delete(norm)
        if (loadedMessageRooms.has(norm) && !hasRoomStream(norm)) {
          needsBackfillRooms.add(norm)
        }
        triggerActivationHydrate()
      } else {
        liveEntry.activeRefCount = Math.max(0, liveEntry.activeRefCount - 1)
        reconcileStreamSubscriptions()
      }
    }

    return Object.assign(releaseFn, { setActive })
  }

  const reconnectRoom = async (sessionId: string): Promise<void> => {
    if (disposed) return
    const trimmed = sessionId.trim()
    const norm = normalizeApsisSessionId(trimmed)
    if (!trimmed || !norm) return
    const existing = retainedRooms.get(norm)
    if (existing && existing.refCount > 0) {
      existing.lastActivatedSeq = ++retainActivateSeq
    }
    failedHydrateRooms.delete(norm)
    ensureTimeline(trimmed)
    if (!getClients().groupChat) return
    await hydrateRetainedRoom(trimmed, norm, { forceRefresh: true })
  }

  const loadEarlierMessages = async (sessionId: string): Promise<void> => {
    const norm = normalizeApsisSessionId(sessionId)
    const timeline = timelines.get(norm)
    if (!timeline || !timeline.hasMore || timeline.loadingOlder || timeline.nextBeforeSeq === null) {
      return
    }
    await loadMessages(sessionId, {
      beforeSeq: timeline.nextBeforeSeq,
      limit: defaultLimit,
    })
  }

  const createRoom = async (
    input: LoungeCreateInput,
    createOpts?: { readonly shouldActivate?: () => boolean },
  ): Promise<LoungeRoomSummary> => {
    const client = requireGroupClient()
    const startServiceGen = serviceGeneration
    const trimmedUserPersonaId =
      typeof input.userPersonaId === 'string' ? input.userPersonaId.trim() : ''
    const payload = {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.topic !== undefined ? { topic: input.topic.trim() } : {}),
      memberAgentIds: [...input.memberAgentIds],
      ...(input.maxRelayHops !== undefined ? { maxRelayHops: input.maxRelayHops } : {}),
      ...(input.routingMode !== undefined ? { routingMode: input.routingMode } : {}),
      ...(input.memoryMode !== undefined ? { memoryMode: input.memoryMode } : {}),
      ...(input.hideHumanIdentity !== undefined
        ? { hideHumanIdentity: input.hideHumanIdentity }
        : {}),
      ...(trimmedUserPersonaId ? { userPersonaId: trimmedUserPersonaId } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    }

    const view =
      typeof client.createGroup === 'function'
        ? await client.createGroup(payload)
        : typeof client.invokeAction === 'function'
          ? await client.invokeAction<ApsisGroupSessionViewLike>({
              action: 'create_group',
              ...payload,
            })
          : (() => {
              throw new Error('Group chat client does not support createGroup')
            })()

    if (disposed || serviceGeneration !== startServiceGen) {
      const profileMap = buildProfileMap(getClients().agentProfile?.store.getSnapshot()?.profiles)
      return normalizeRoomSummary(
        view,
        profileMap,
        getClients().memory?.store.getSnapshot() ?? null,
        undefined,
        stateBox.get().defaultRoutingMode,
        stateBox.get().defaultMaxRelayHops,
      )
    }

    const norm = normalizeApsisSessionId(view.sessionId)
    const latestSnap = getClients().groupChat?.store.getSnapshot() ?? null
    const alreadyInSnap = Boolean(
      latestSnap?.groups?.some(g => normalizeApsisSessionId(g.sessionId) === norm),
    )
    if (alreadyInSnap) {
      pendingCreatedRooms.delete(norm)
      roomOverrides.set(norm, { view, baseRevision: latestSnap?.revision })
    } else {
      pendingCreatedRooms.set(norm, {
        view,
        baseRevision: latestSnap?.revision,
        snapshotsSeen: 0,
      })
    }
    // R3-B-P1-02: Decouple adding the newly created room to the roster from auto-activating it,
    // so if the user switched to another room while creation was in flight, their active view & drawer stay intact.
    ensureTimeline(view.sessionId)
    loadedMessageRooms.add(norm)
    needsBackfillRooms.delete(norm)
    const shouldActivate = createOpts?.shouldActivate ? createOpts.shouldActivate() : true
    if (shouldActivate) {
      selectGen += 1
      activeRoomId = view.sessionId
      disconnectUnretainedStreams(norm)
      reconcileStreamSubscriptions({ skipBindNorm: norm })
      syncState()
      bindRoomStream(view.sessionId)
    } else {
      syncState()
    }

    const room = stateBox
      .get()
      .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    if (room) return room
    const profileMap = buildProfileMap(getClients().agentProfile?.store.getSnapshot()?.profiles)
    return normalizeRoomSummary(
      view,
      profileMap,
      getClients().memory?.store.getSnapshot() ?? null,
      undefined,
      stateBox.get().defaultRoutingMode,
      stateBox.get().defaultMaxRelayHops,
    )
  }

  const updateRoom = async (input: LoungeRosterUpdateInput): Promise<LoungeRoomSummary> => {
    const inputNorm = normalizeApsisSessionId(input.sessionId)
    const startServiceGen = serviceGeneration
    const reqSeq = (updateSeqByRoom.get(inputNorm) ?? 0) + 1
    updateSeqByRoom.set(inputNorm, reqSeq)
    const startDeleteGen = roomDeleteGenByRoom.get(inputNorm) ?? 0

    const prevTail = updateQueues.get(inputNorm) ?? Promise.resolve()
    const run = prevTail
      .catch(() => {})
      .then(async (): Promise<LoungeRoomSummary> => {
        // R5-B-P2-01: Abort stale queued updates if the group-chat service was hot-disabled or rebound.
        if (disposed || serviceGeneration !== startServiceGen) {
          throw new Error('Group chat client service is unavailable')
        }
        const client = requireGroupClient()
        const existingRoom = stateBox
          .get()
          .rooms.find(r => normalizeApsisSessionId(r.sessionId) === inputNorm)
        if (existingRoom?.state === 'indexed') {
          await api.openRoom(input.sessionId)
          if (disposed || serviceGeneration !== startServiceGen) {
            throw new Error('Group chat client service is unavailable')
          }
        }
        const userPersonaPatch =
          input.userPersonaId === undefined
            ? {}
            : {
                userPersonaId:
                  typeof input.userPersonaId === 'string' && input.userPersonaId.trim()
                    ? input.userPersonaId.trim()
                    : null,
              }
        const patch = {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.topic !== undefined
            ? { topic: input.topic.trim() }
            : {}),
          ...(input.memberAgentIds !== undefined
            ? { memberAgentIds: [...input.memberAgentIds] }
            : {}),
          ...(input.maxRelayHops !== undefined ? { maxRelayHops: input.maxRelayHops } : {}),
          ...(input.routingMode !== undefined ? { routingMode: input.routingMode } : {}),
          ...(input.hideHumanIdentity !== undefined
            ? { hideHumanIdentity: input.hideHumanIdentity }
            : {}),
          ...userPersonaPatch,
        }
        const payload = {
          sessionId: input.sessionId,
          ...patch,
        }

        const view =
          typeof client.updateRoster === 'function'
            ? client.updateRoster.length >= 2
              ? await (
                  client.updateRoster as unknown as (
                    sessionId: string,
                    p: typeof patch,
                  ) => Promise<ApsisGroupSessionViewLike>
                )(input.sessionId, patch)
              : await client.updateRoster(payload)
            : typeof client.invokeAction === 'function'
              ? await client.invokeAction<ApsisGroupSessionViewLike>({
                  action: 'update_roster',
                  ...payload,
                })
              : (() => {
                  throw new Error('Group chat client does not support updateRoster')
                })()

        const norm = normalizeApsisSessionId(view.sessionId)
        if (disposed || serviceGeneration !== startServiceGen) {
          const profileMap = buildProfileMap(
            getClients().agentProfile?.store.getSnapshot()?.profiles,
          )
          return normalizeRoomSummary(
            view,
            profileMap,
            getClients().memory?.store.getSnapshot() ?? null,
            relayOverrides.get(norm)?.relay,
            stateBox.get().defaultRoutingMode,
            stateBox.get().defaultMaxRelayHops,
          )
        }

        // R2-P2-01: commit every succeeded serialized step monotonically (not only when `reqSeq === latest`),
        // so if a later queued request fails, earlier committed server updates stay reflected in UI state.
        const notDeletedDuringReq = (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen
        if (notDeletedDuringReq && reqSeq > (appliedUpdateSeqByRoom.get(norm) ?? 0)) {
          appliedUpdateSeqByRoom.set(norm, reqSeq)
          const latestSnap = getClients().groupChat?.store.getSnapshot() ?? null
          roomOverrides.set(norm, { view, baseRevision: latestSnap?.revision })
          syncState()
        }
        const room = stateBox
          .get()
          .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
        if (room) return room
        const profileMap = buildProfileMap(getClients().agentProfile?.store.getSnapshot()?.profiles)
        return normalizeRoomSummary(
          view,
          profileMap,
          getClients().memory?.store.getSnapshot() ?? null,
          relayOverrides.get(norm)?.relay,
          stateBox.get().defaultRoutingMode,
          stateBox.get().defaultMaxRelayHops,
        )
      })

    updateQueues.set(inputNorm, run)
    let pendingSet = pendingUpdatesByRoom.get(inputNorm)
    if (!pendingSet) {
      pendingSet = new Set()
      pendingUpdatesByRoom.set(inputNorm, pendingSet)
    }
    pendingSet.add(run)
    try {
      return await run
    } finally {
      pendingSet.delete(run)
      if (pendingSet.size === 0 && pendingUpdatesByRoom.get(inputNorm) === pendingSet) {
        pendingUpdatesByRoom.delete(inputNorm)
      }
      if (updateQueues.get(inputNorm) === run) {
        updateQueues.delete(inputNorm)
      }
    }
  }

  const sendMessage = async (input: LoungeSendMessageInput): Promise<void> => {
    if (disposed) return
    const client = requireGroupClient()
    const trimmedText = typeof input.text === 'string' ? input.text.trim() : ''
    const drafts = input.attachments ?? []
    if (!trimmedText && drafts.length === 0) {
      return
    }

    const norm = normalizeApsisSessionId(input.sessionId)
    const startDeleteGen = roomDeleteGenByRoom.get(norm) ?? 0
    const startServiceGen = serviceGeneration
    const wasKeptAliveAtStart = isRoomKeptAlive(norm)

    inFlightSendsByRoom.set(norm, (inFlightSendsByRoom.get(norm) ?? 0) + 1)
    let openedTempStream = false
    try {
      // B3-P1-03: Wait for any in-flight instant-save updates on this room before dispatching the message.
      while (true) {
        const pending = pendingUpdatesByRoom.get(norm)
        if (!pending || pending.size === 0) break
        await Promise.all(Array.from(pending))
        if (disposed || (roomDeleteGenByRoom.get(norm) ?? 0) !== startDeleteGen) {
          return
        }
        // R2-P1-01: Pre-submit service replacement/hot-disable MUST reject so LoungeComposer restores unsent draft & attachments.
        if (serviceGeneration !== startServiceGen) {
          throw new Error('Group chat client service is unavailable')
        }
      }
      let currentRoom = stateBox
        .get()
        .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      let wokeColdRoom = false
      if (currentRoom?.state === 'indexed') {
        await api.openRoom(input.sessionId)
        if (disposed || (roomDeleteGenByRoom.get(norm) ?? 0) !== startDeleteGen) {
          return
        }
        // R2-P1-01: Pre-submit service change after cold openRoom rejects cleanly so user draft is preserved.
        if (serviceGeneration !== startServiceGen) {
          throw new Error('Group chat client service is unavailable')
        }
        wokeColdRoom = true
        currentRoom = stateBox
          .get()
          .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      }

      // UX6-P1-03, R2-P1-02 & R4-P2-01: Verify live retention/focus AFTER every await before binding SSE.
      // Never resurrect an SSE socket for a room that was retained at start and closed/released
      // during `updateRoster` / `openRoom`. Pass `allowClosedNorm: norm` so explicit sends recover
      // previously `streamClosed` rooms within the unified `<= 3` budget, and reserve a budget slot
      // even for ephemeral direct-send streams on unretained rooms (`activeRoomId === null`).
      if (typeof client.subscribeRoomStream === 'function') {
        const keptAliveNow = isRoomKeptAlive(norm)
        if (keptAliveNow) {
          const retainedEntry = retainedRooms.get(norm)
          if (retainedEntry && retainedEntry.refCount > 0) {
            retainedEntry.lastActivatedSeq = ++retainActivateSeq
          }
          reconcileStreamSubscriptions({ skipBindNorm: norm, allowClosedNorm: norm })
          if (shouldRoomHaveLiveStream(norm, undefined, { allowClosedNorm: norm })) {
            bindRoomStream(input.sessionId)
            if (hasRoomStream(norm) && !isHandshakeCompleted(norm)) {
              pendingHandshakeBackfillRooms.add(norm)
            }
          }
        } else if (!wasKeptAliveAtStart && activeRoomId === null) {
          disconnectUnretainedStreams(norm)
          reconcileStreamSubscriptions({
            skipBindNorm: norm,
            allowClosedNorm: norm,
            ephemeralNorm: norm,
          })
          const hadStreamBefore = hasRoomStream(norm)
          if (
            shouldRoomHaveLiveStream(norm, undefined, {
              allowClosedNorm: norm,
              ephemeralNorm: norm,
            })
          ) {
            bindRoomStream(input.sessionId, { ephemeral: true })
            if (!hadStreamBefore && hasRoomStream(norm)) {
              openedTempStream = true
            }
            if (hasRoomStream(norm) && !isHandshakeCompleted(norm)) {
              pendingHandshakeBackfillRooms.add(norm)
            }
          }
        }
      }
      if (wokeColdRoom && !loadedMessageRooms.has(norm) && (isRoomKeptAlive(norm) || openedTempStream)) {
        void loadMessages(input.sessionId).catch(() => {
          if (
            !disposed &&
            serviceGeneration === startServiceGen &&
            (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen
          ) {
            needsBackfillRooms.add(norm)
          }
        })
      }

      const clientNonce = `opt-${String(Date.now())}-${String(++nonceSeq)}`
      const currentTimeline = ensureTimeline(input.sessionId)
      const maxSeq = currentTimeline.messages.reduce((max, m) => Math.max(max, m.seq), 0)
      const optimisticSenderName =
        currentRoom?.effectiveHumanDisplayName?.trim() || stateBox.get().humanDisplayName.trim()
      const optimisticMessage: LoungeMessage = {
        id: clientNonce,
        seq: maxSeq + 1,
        role: 'user',
        text: trimmedText,
        ...(optimisticSenderName ? { senderDisplayName: optimisticSenderName } : {}),
        ...(drafts.length > 0
          ? {
              attachments: drafts.map(att => ({
                id: att.id,
                kind: att.kind,
                name: att.name,
                mimeType: att.mimeType,
                sizeBytes: att.sizeBytes,
                ...(att.previewUrl ? { previewUrl: att.previewUrl } : {}),
                ...(att.textPreview ? { textPreview: att.textPreview } : {}),
              })),
            }
          : {}),
        createdAt: Date.now(),
        optimistic: true,
        clientNonce,
      }

      updateTimeline(input.sessionId, prev => ({
        ...prev,
        streamError: null,
        error: null,
        messages: sortTimelineMessages([...prev.messages, optimisticMessage]),
      }))

      const wireAttachments: readonly ApsisGroupAttachmentInputLike[] | undefined =
        drafts.length > 0
          ? drafts.map(att => ({
              kind: att.kind,
              name: att.name,
              mimeType: att.mimeType,
              dataBase64: att.dataBase64,
            }))
          : undefined

      try {
        if (typeof client.sendMessage === 'function') {
          await client.sendMessage({
            sessionId: input.sessionId,
            ...(trimmedText ? { text: trimmedText } : {}),
            ...(wireAttachments ? { attachments: wireAttachments } : {}),
          })
        } else if (typeof client.invokeAction === 'function') {
          await client.invokeAction({
            action: 'send_message',
            sessionId: input.sessionId,
            ...(trimmedText ? { text: trimmedText } : {}),
            ...(wireAttachments ? { attachments: wireAttachments } : {}),
          })
        } else {
          throw new Error('Group chat client does not support sendMessage')
        }

        if (disposed || serviceGeneration !== startServiceGen) return

        // R4-B-P3-01: Guard fallback reload against rooms deleted while sendMessage was in flight.
        const roomStillAliveAfterSend =
          (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen &&
          stateBox.get().rooms.some(r => normalizeApsisSessionId(r.sessionId) === norm)
        if (
          roomStillAliveAfterSend &&
          (isRoomKeptAlive(norm) || openedTempStream) &&
          (typeof client.subscribeRoomStream !== 'function' || !hasRoomStream(norm))
        ) {
          void loadMessages(input.sessionId).catch(() => {
            if (
              !disposed &&
              serviceGeneration === startServiceGen &&
              (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen
            ) {
              needsBackfillRooms.add(norm)
            }
          })
        }
        if (openedTempStream && !isRoomKeptAlive(norm)) {
          const tempEntry = retainedRooms.get(norm)
          if (tempEntry?.ephemeral) {
            scheduleEphemeralStreamCleanup(norm, tempEntry)
          }
        }
      } catch (err) {
        if (openedTempStream && !isRoomKeptAlive(norm) && serviceGeneration === startServiceGen) {
          disconnectRoomStream(norm, { removeEntry: true })
        }
        // R3-B-P2-01: Never recreate or mutate timeline state for a room deleted while sendMessage was in flight.
        const roomStillAlive =
          serviceGeneration === startServiceGen &&
          (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen &&
          timelines.has(norm) &&
          stateBox.get().rooms.some(r => normalizeApsisSessionId(r.sessionId) === norm)
        if (!disposed && roomStillAlive) {
          timelineErrorGenByRoom.set(norm, (timelineErrorGenByRoom.get(norm) ?? 0) + 1)
          updateTimeline(input.sessionId, prev => ({
            ...prev,
            messages: prev.messages.filter(m => m.clientNonce !== clientNonce),
            error: err instanceof Error ? err.message : String(err),
          }))
        }
        throw err
      }
    } finally {
      if (serviceGeneration === startServiceGen) {
        const nextCount = Math.max(0, (inFlightSendsByRoom.get(norm) ?? 1) - 1)
        if (nextCount === 0) {
          inFlightSendsByRoom.delete(norm)
          reconcileRetainedRooms()
        } else {
          inFlightSendsByRoom.set(norm, nextCount)
        }
      }
    }
  }

  const stopRelay = async (sessionId: string, abortActiveStream = true): Promise<void> => {
    const client = requireGroupClient()
    if (typeof client.stopRelay === 'function') {
      await client.stopRelay(sessionId, abortActiveStream)
      return
    }
    if (typeof client.invokeAction === 'function') {
      await client.invokeAction({
        action: 'stop_relay',
        sessionId,
        abortActiveStream,
      })
      return
    }
    throw new Error('Group chat client does not support stopRelay')
  }

  const retrySpeaker = async (
    sessionId: string,
    opts?: { readonly messageId?: string; readonly agentId?: string },
  ): Promise<ApsisGroupEnqueuedRetryResultLike | void> => {
    if (disposed) return
    const client = requireGroupClient()
    const norm = normalizeApsisSessionId(sessionId)
    const startDeleteGen = roomDeleteGenByRoom.get(norm) ?? 0
    const startServiceGen = serviceGeneration
    const wasKeptAliveAtStart = isRoomKeptAlive(norm)

    inFlightSendsByRoom.set(norm, (inFlightSendsByRoom.get(norm) ?? 0) + 1)
    let openedTempStream = false
    try {
      const currentRoom = stateBox
        .get()
        .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      let wokeColdRoom = false
      if (currentRoom?.state === 'indexed') {
        await api.openRoom(sessionId)
        if (disposed || (roomDeleteGenByRoom.get(norm) ?? 0) !== startDeleteGen) {
          return
        }
        if (serviceGeneration !== startServiceGen) {
          throw new Error('Group chat client service is unavailable')
        }
        wokeColdRoom = true
      }
      if (typeof client.subscribeRoomStream === 'function') {
        const keptAliveNow = isRoomKeptAlive(norm)
        if (keptAliveNow) {
          const retainedEntry = retainedRooms.get(norm)
          if (retainedEntry && retainedEntry.refCount > 0) {
            retainedEntry.lastActivatedSeq = ++retainActivateSeq
          }
          reconcileStreamSubscriptions({ skipBindNorm: norm, allowClosedNorm: norm })
          if (shouldRoomHaveLiveStream(norm, undefined, { allowClosedNorm: norm })) {
            bindRoomStream(sessionId)
            if (hasRoomStream(norm) && !isHandshakeCompleted(norm)) {
              pendingHandshakeBackfillRooms.add(norm)
            }
          }
        } else if (!wasKeptAliveAtStart && activeRoomId === null) {
          disconnectUnretainedStreams(norm)
          reconcileStreamSubscriptions({
            skipBindNorm: norm,
            allowClosedNorm: norm,
            ephemeralNorm: norm,
          })
          const hadStreamBefore = hasRoomStream(norm)
          if (
            shouldRoomHaveLiveStream(norm, undefined, {
              allowClosedNorm: norm,
              ephemeralNorm: norm,
            })
          ) {
            bindRoomStream(sessionId, { ephemeral: true })
            if (!hadStreamBefore && hasRoomStream(norm)) {
              openedTempStream = true
            }
            if (hasRoomStream(norm) && !isHandshakeCompleted(norm)) {
              pendingHandshakeBackfillRooms.add(norm)
            }
          }
        }
      }
      if (wokeColdRoom && !loadedMessageRooms.has(norm) && (isRoomKeptAlive(norm) || openedTempStream)) {
        void loadMessages(sessionId).catch(() => {
          if (
            !disposed &&
            serviceGeneration === startServiceGen &&
            (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen
          ) {
            needsBackfillRooms.add(norm)
          }
        })
      }
      const payload = {
        sessionId,
        ...(opts?.messageId ? { messageId: opts.messageId } : {}),
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
      }
      let result: ApsisGroupEnqueuedRetryResultLike | void
      try {
        if (typeof client.retrySpeaker === 'function') {
          result = await client.retrySpeaker(payload)
        } else if (typeof client.invokeAction === 'function') {
          result = await client.invokeAction<ApsisGroupEnqueuedRetryResultLike>({
            action: 'retry_speaker',
            ...payload,
          })
        } else {
          throw new Error('Group chat client does not support retrySpeaker')
        }
      } catch (err) {
        if (openedTempStream && !isRoomKeptAlive(norm) && serviceGeneration === startServiceGen) {
          disconnectRoomStream(norm, { removeEntry: true })
        }
        throw err
      }
      if (disposed || serviceGeneration !== startServiceGen) return result
      const roomStillAliveAfterRetry =
        (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen &&
        stateBox.get().rooms.some(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (
        roomStillAliveAfterRetry &&
        (isRoomKeptAlive(norm) || openedTempStream) &&
        (typeof client.subscribeRoomStream !== 'function' || !hasRoomStream(norm))
      ) {
        void loadMessages(sessionId).catch(() => {
          if (
            !disposed &&
            serviceGeneration === startServiceGen &&
            (roomDeleteGenByRoom.get(norm) ?? 0) === startDeleteGen
          ) {
            needsBackfillRooms.add(norm)
          }
        })
      }
      if (openedTempStream && !isRoomKeptAlive(norm)) {
        const tempEntry = retainedRooms.get(norm)
        if (tempEntry?.ephemeral) {
          scheduleEphemeralStreamCleanup(norm, tempEntry)
        }
      }
      return result
    } finally {
      if (serviceGeneration === startServiceGen) {
        const nextCount = Math.max(0, (inFlightSendsByRoom.get(norm) ?? 1) - 1)
        if (nextCount === 0) {
          inFlightSendsByRoom.delete(norm)
          reconcileRetainedRooms()
        } else {
          inFlightSendsByRoom.set(norm, nextCount)
        }
      }
    }
  }

  const compactRoom = async (
    sessionId: string,
    keepRecentMessages?: number,
  ): Promise<LoungeCompactResult | void> => {
    const client = requireGroupClient()
    const norm = normalizeApsisSessionId(sessionId)
    const startServiceGen = serviceGeneration
    const currentRoom = stateBox
      .get()
      .rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    if (currentRoom?.state === 'indexed') {
      await api.openRoom(sessionId)
      if (disposed || serviceGeneration !== startServiceGen) return
    }
    let result: ApsisGroupCompactResultLike | void
    if (typeof client.invokeAction === 'function') {
      result = await client.invokeAction<ApsisGroupCompactResultLike>({
        action: 'compact_group',
        sessionId,
        ...(keepRecentMessages !== undefined ? { keepRecentMessages } : {}),
      })
    } else if (typeof client.compactGroup === 'function') {
      result = await client.compactGroup(
        sessionId,
        keepRecentMessages !== undefined ? { keepRecentMessages } : undefined,
      )
    } else {
      throw new Error('Group chat client does not support compactGroup')
    }
    if (disposed || serviceGeneration !== startServiceGen) return result
    // B-P2-09: isolate follow-up history reload so a transient reload error never makes a completed compaction appear failed.
    let refreshFailed = false
    try {
      await loadMessages(sessionId)
    } catch {
      refreshFailed = true
    }
    if (refreshFailed) {
      return {
        ...(result ?? { compacted: true }),
        refreshFailed: true,
      }
    }
    return result
  }

  const deleteRoom = async (
    sessionId: string,
    deleteOpts?: { readonly archivedSessionIds?: ReadonlySet<string> },
  ): Promise<void> => {
    const client = requireGroupClient()
    const norm = normalizeApsisSessionId(sessionId)
    const startServiceGen = serviceGeneration
    if (deleteOpts?.archivedSessionIds) {
      pendingDeleteArchiveSets.set(norm, deleteOpts.archivedSessionIds)
    }
    try {
      if (typeof client.deleteGroup === 'function') {
        await client.deleteGroup(sessionId)
      } else if (typeof client.invokeAction === 'function') {
        await client.invokeAction({
          action: 'delete_group',
          sessionId,
        })
      } else {
        throw new Error('Group chat client does not support deleteGroup')
      }

      if (disposed || serviceGeneration !== startServiceGen) return
      disconnectRoomStream(norm, { removeEntry: true })
      inFlightHydrations.delete(norm)
      inFlightSendsByRoom.delete(norm)
      latestLoadSeqByRoom.delete(norm)
      appliedLatestLoadSeqByRoom.delete(norm)
      lastUpstreamRoomSigByNorm.delete(norm)
      failedHydrateRooms.delete(norm)
      timelines.delete(norm)
      relayOverrides.delete(norm)
      roomOverrides.delete(norm)
      lastAuthoritativeGroupsByNorm.delete(norm)
      pendingCreatedRooms.delete(norm)
      loadedMessageRooms.delete(norm)
      needsBackfillRooms.delete(norm)
      pendingHandshakeBackfillRooms.delete(norm)
      updateQueues.delete(norm)
      pendingUpdatesByRoom.delete(norm)
      updateSeqByRoom.delete(norm)
      appliedUpdateSeqByRoom.delete(norm)
      roomDeleteGenByRoom.set(norm, (roomDeleteGenByRoom.get(norm) ?? 0) + 1)

      let nextActiveAfterDelete: string | null = null
      if (activeRoomId && normalizeApsisSessionId(activeRoomId) === norm) {
        selectGen += 1
        const remaining = stateBox
          .get()
          .rooms.filter(r => normalizeApsisSessionId(r.sessionId) !== norm)
        const archiveSet = deleteOpts?.archivedSessionIds ?? null
        nextActiveAfterDelete =
          remaining.find(r => !isLoungeRoomArchived(r.sessionId, archiveSet))?.sessionId ??
          remaining[0]?.sessionId ??
          null
        activeRoomId = nextActiveAfterDelete
      }
      syncState()
      if (!disposed && serviceGeneration === startServiceGen && nextActiveAfterDelete) {
        await api.selectRoom(nextActiveAfterDelete).catch(() => {})
      } else if (!disposed && serviceGeneration === startServiceGen && activeRoomId) {
        const activeNorm = normalizeApsisSessionId(activeRoomId)
        reconcileStreamSubscriptions({ skipBindNorm: activeNorm, allowClosedNorm: activeNorm })
        bindRoomStream(activeRoomId)
      } else if (!disposed && serviceGeneration === startServiceGen) {
        reconcileRetainedRooms()
      }
    } finally {
      pendingDeleteArchiveSets.delete(norm)
    }
  }

  const clearStreamError = (sessionId: string): void => {
    if (disposed) return
    const norm = normalizeApsisSessionId(sessionId)
    const existing = timelines.get(norm)
    if (!existing || !existing.streamError) return
    timelines.set(norm, { ...existing, streamError: null })
    syncState()
  }

  const refresh = async (): Promise<void> => {
    if (disposed) return
    rebindServices()
    const startServiceGen = serviceGeneration
    const clients = getClients()
    await Promise.all([
      clients.groupChat?.refresh?.() ?? Promise.resolve(),
      clients.agentProfile?.refresh?.() ?? Promise.resolve(),
      clients.memory?.refresh?.() ?? Promise.resolve(),
    ])
    if (disposed || serviceGeneration !== startServiceGen) return
    syncState()
    reconcileRetainedRooms()
    if (activeRoomId && clients.groupChat) {
      await loadMessages(activeRoomId).catch(() => {})
    }
  }

  const api: LoungeAdapter = {
    state: stateBox.observable,
    locale: localeBox.observable,
    setLocale(next) {
      if (disposed) return
      const localeService = softService<LocaleServiceLike>(ctx, 'locale')
      localeService?.setLocale?.(next)
      if (!options.localeObservable && typeof localeService?.subscribe !== 'function') {
        localeBox.set(next)
      }
    },
    refresh,
    selectRoom,
    retainRoom,
    reconnectRoom,
    openRoom,
    loadMessages,
    loadEarlierMessages,
    createRoom,
    clearStreamError,
    updateRoom,
    sendMessage,
    stopRelay,
    retrySpeaker,
    compactRoom,
    deleteRoom,
    prepareAttachments: prepareLoungeAttachments,
    dispose() {
      if (disposed) return
      disposed = true
      for (const cleanup of [...cleanups].reverse()) {
        try {
          cleanup()
        } catch {
          // Ignore teardown errors.
        }
      }
      cleanups.length = 0
      pendingHandshakeBackfillRooms.clear()
      retainedRooms.clear()
      inFlightHydrations.clear()
      inFlightOpens.clear()
      inFlightSendsByRoom.clear()
      latestLoadSeqByRoom.clear()
      appliedLatestLoadSeqByRoom.clear()
      historyResetGenByRoom.clear()
      historyConfirmedIdsByRoom.clear()
      lastUpstreamRoomSigByNorm.clear()
      failedHydrateRooms.clear()
      updateQueues.clear()
      pendingUpdatesByRoom.clear()
      updateSeqByRoom.clear()
      appliedUpdateSeqByRoom.clear()
      roomDeleteGenByRoom.clear()
      timelineErrorGenByRoom.clear()
      pendingDeleteArchiveSets.clear()
      stateBox.clear()
      localeBox.clear()
    },
  }

  return api
}

// ---------------------------------------------------------------------------
// 2. Deterministic Mock Lounge Adapter (Showcase & Unit Tests — 7 Scenarios)
// ---------------------------------------------------------------------------

/** Fixed deterministic timestamp (`2026-12-03T12:00:00.000Z`) for reproducible Showcase screenshots. */
export const LOUNGE_MOCK_FIXED_NOW_MS = Date.UTC(2026, 11, 3, 12, 0, 0)

function createMockProfiles(): readonly LoungeMember[] {
  return [
    {
      agentId: 'architect',
      displayName: 'Architect',
      bio: 'System architecture, interfaces, and modular boundaries',
      accentColor: AGENT_ACCENT_PRESETS[0]!.hex,
      primaryModel: { provider: 'openai', model: 'gpt-5.2' },
    },
    {
      agentId: 'researcher',
      displayName: 'Researcher',
      bio: 'Technical research, benchmarks, and evidence synthesis',
      accentColor: AGENT_ACCENT_PRESETS[1]!.hex,
      primaryModel: { provider: 'anthropic', model: 'claude-sonnet-4' },
    },
    {
      agentId: 'critic',
      displayName: 'Critic',
      bio: 'Edge-case review, race detection, and failure-mode analysis',
      accentColor: AGENT_ACCENT_PRESETS[2]!.hex,
      primaryModel: { provider: 'deepseek', model: 'deepseek-reasoner' },
    },
    {
      agentId: 'editor',
      displayName: 'Editor',
      bio: 'Documentation clarity, concise copy, and information hierarchy',
      accentColor: AGENT_ACCENT_PRESETS[5]!.hex,
      primaryModel: { provider: 'google', model: 'gemini-2.5-pro' },
    },
  ]
}

function createMockUserPersonas(isZh: boolean): readonly ApsisUserPersonaRecordLike[] {
  return [
    {
      personaId: 'reviewer-alex',
      displayName: isZh ? '主控审校' : 'Alex Chen',
      bio: isZh
        ? '系统设计与架构评审负责人，偏好清晰边界与低噪声结论。'
        : 'Systems architecture reviewer focused on clean interfaces and concise tradeoffs.',
    },
    {
      personaId: 'product-morgan',
      displayName: isZh ? '产品策划' : 'Morgan Lin',
      bio: isZh
        ? '关注交互节奏、信息层级与跨端可用性体验。'
        : 'Product lead focused on interaction pacing, clarity, and workflow ergonomics.',
    },
  ]
}

function resolveMockRoomIdentity(
  explicitPersonaId: string | undefined,
  userPersonas: readonly ApsisUserPersonaRecordLike[],
  defaultUserPersonaId: string | null,
  fallbackDisplayName: string,
): Pick<
  LoungeRoomSummary,
  | 'userPersonaId'
  | 'effectiveHumanDisplayName'
  | 'effectiveHumanBio'
  | 'effectiveHumanAvatar'
  | 'resolvedUserPersonaId'
  | 'userPersonaMissing'
> {
  const trimmed = explicitPersonaId?.trim() || ''
  if (trimmed) {
    const matched = userPersonas.find(p => p.personaId === trimmed)
    if (matched) {
      return {
        userPersonaId: matched.personaId,
        effectiveHumanDisplayName: matched.displayName.trim() || fallbackDisplayName,
        ...(matched.bio.trim() ? { effectiveHumanBio: matched.bio.trim() } : {}),
        ...(matched.avatar ? { effectiveHumanAvatar: matched.avatar } : {}),
        resolvedUserPersonaId: matched.personaId,
        userPersonaMissing: false,
      }
    }
    return {
      userPersonaId: trimmed,
      effectiveHumanDisplayName: fallbackDisplayName,
      resolvedUserPersonaId: null,
      userPersonaMissing: true,
    }
  }
  const active = defaultUserPersonaId
    ? userPersonas.find(p => p.personaId === defaultUserPersonaId)
    : undefined
  if (active) {
    return {
      effectiveHumanDisplayName: active.displayName.trim() || fallbackDisplayName,
      ...(active.bio.trim() ? { effectiveHumanBio: active.bio.trim() } : {}),
      ...(active.avatar ? { effectiveHumanAvatar: active.avatar } : {}),
      resolvedUserPersonaId: active.personaId,
      userPersonaMissing: false,
    }
  }
  return {
    effectiveHumanDisplayName: fallbackDisplayName,
    resolvedUserPersonaId: null,
    userPersonaMissing: false,
  }
}

function createSampleCodeMessage(isZh: boolean): string {
  if (isZh) {
    return [
      '### 建议采用按房间隔离的事件订阅',
      '',
      '为避免跨轮次切换时把上一位发言者的流式增量写错位置，每个实时草稿都必须以 `attemptId` 为主键并校验 `agentId`：',
      '',
      '```ts',
      'export interface StreamFrame {',
      '  readonly attemptId: string',
      '  readonly agentId: string',
      '  readonly deltaText?: string',
      '}',
      '',
      'export function appendDraftDelta(',
      '  drafts: Map<string, { agentId: string; text: string }>,',
      '  frame: StreamFrame,',
      '): void {',
      '  const entry = drafts.get(frame.attemptId)',
      '  if (!entry || entry.agentId !== frame.agentId) return',
      '  if (frame.deltaText) entry.text += frame.deltaText',
      '}',
      '```',
      '',
      '@Researcher 麻烦核对一下 `150ms` 节流窗口下快速接力时的实测延迟，再请 @Critic 看看中断边界。',
    ].join('\n')
  }
  return [
    '### Per-room isolated stream subscriptions',
    '',
    'To prevent cross-speaker misattribution during rapid relay handoffs, key every live draft by `attemptId` and guard on `agentId`:',
    '',
    '```ts',
    'export interface StreamFrame {',
    '  readonly attemptId: string',
    '  readonly agentId: string',
    '  readonly deltaText?: string',
    '}',
    '',
    'export function appendDraftDelta(',
    '  drafts: Map<string, { agentId: string; text: string }>,',
    '  frame: StreamFrame,',
    '): void {',
    '  const entry = drafts.get(frame.attemptId)',
    '  if (!entry || entry.agentId !== frame.agentId) return',
    '  if (frame.deltaText) entry.text += frame.deltaText',
    '}',
    '```',
    '',
    '@Researcher could you verify observed handoff latency under a `150ms` throttle, and @Critic check interrupt edge cases?',
  ].join('\n')
}

/**
 * Creates a deterministic, strictly neutral mock `LoungeAdapter` supporting all 7 Showcase scenarios:
 * `'active-chat' | 'relay-streaming' | 'mention-picker' | 'room-drawer' | 'create-room' | 'empty' | 'unavailable'`.
 */
export function createMockLoungeAdapter(
  scenarioOrOptions: LoungeMockScenario | MockLoungeAdapterOptions = 'active-chat',
): LoungeAdapter {
  const opts: MockLoungeAdapterOptions =
    typeof scenarioOrOptions === 'string' ? { scenario: scenarioOrOptions } : scenarioOrOptions
  const scenario: LoungeMockScenario = opts.scenario ?? 'active-chat'
  const nowMs = opts.nowMs ?? LOUNGE_MOCK_FIXED_NOW_MS
  const initialLocale: LoungeLocale = opts.initialLocale ?? 'zh'
  const isZh = initialLocale === 'zh'

  let disposed = false
  const profiles = createMockProfiles()
  const mockUserPersonas = createMockUserPersonas(isZh)
  const mockDefaultUserPersonaId = mockUserPersonas[0]?.personaId ?? null
  const mockFallbackHumanName = isZh ? '你' : 'User'
  const profileById = new Map<string, LoungeMember>(profiles.map(p => [p.agentId, p]))
  const pickMembers = (ids: readonly string[]): readonly LoungeMember[] =>
    ids.map(id => profileById.get(id)!).filter(Boolean)

  const iso = (offsetMinutes: number): string =>
    new Date(nowMs - offsetMinutes * 60_000).toISOString()

  const localeBox = createBox<LoungeLocale>(initialLocale)
  const cleanups: (() => void)[] = []
  if (opts.localeObservable) {
    cleanups.push(attachLocaleMirror(opts.localeObservable, localeBox, () => disposed))
  }

  let nextRoomSeq = 10
  let nextMsgSeq = 200

  const makeInitialState = (): LoungeSnapshot => {
    if (scenario === 'unavailable') {
      return {
        available: false,
        memoryConnected: true,
        defaultRoutingMode: 'mention_and_judge',
        defaultMaxRelayHops: 3,
        humanDisplayName: mockFallbackHumanName,
        interruptActiveStreamOnUserMessage: true,
        enablePerTurnMemoryRecall: true,
        sharePublicFactsInGroup: true,
        rooms: [],
        availableProfiles: profiles,
        userPersonas: mockUserPersonas,
        defaultUserPersonaId: mockDefaultUserPersonaId,
        activeRoomId: null,
        timelines: {},
        lastError: null,
      }
    }

    if (scenario === 'empty') {
      return {
        available: true,
        memoryConnected: true,
        defaultRoutingMode: 'mention_and_judge',
        defaultMaxRelayHops: 3,
        humanDisplayName: mockFallbackHumanName,
        interruptActiveStreamOnUserMessage: true,
        enablePerTurnMemoryRecall: true,
        sharePublicFactsInGroup: true,
        rooms: [],
        availableProfiles: profiles,
        userPersonas: mockUserPersonas,
        defaultUserPersonaId: mockDefaultUserPersonaId,
        activeRoomId: null,
        timelines: {},
        lastError: null,
      }
    }

    const room1MemberIds =
      scenario === 'mention-picker'
        ? (['architect', 'researcher', 'critic', 'editor'] as const)
        : (['architect', 'researcher', 'critic'] as const)

    const isStreamingScenario = scenario === 'relay-streaming'

    const room1: LoungeRoomSummary = {
      sessionId: 'room-arch-review',
      groupId: 'grp_arch0001',
      title: isZh ? '架构评审室' : 'Architecture Review',
      topic: isZh
        ? '多角色实时流隔离、接力预算与中性压缩边界'
        : 'Multi-speaker stream isolation, relay budget, and neutral compaction',
      state: 'loaded',
      memberAgentIds: [...room1MemberIds],
      members: pickMembers(room1MemberIds),
      maxRelayHops: 3,
      routingMode: 'mention_and_judge',
      memoryMode: 'readonly',
      memoryModeLocked: true,
      hideHumanIdentity: false,
      ...resolveMockRoomIdentity(
        undefined,
        mockUserPersonas,
        mockDefaultUserPersonaId,
        mockFallbackHumanName,
      ),
      relay: isStreamingScenario
        ? {
            phase: 'speaking',
            thinkingAgentId: 'researcher',
            activeSpeakerName: 'Researcher',
            activeAttemptId: 'mock-att-live-1',
            queuedAgentIds: ['critic'],
            remainingRelayHops: 2,
            interruptedByUser: false,
            activeTurn: 4,
            currentRelayHop: 1,
            lastSpeakerAgentId: 'architect',
          }
        : {
            phase: 'idle',
            thinkingAgentId: null,
            activeSpeakerName: null,
            activeAttemptId: null,
            queuedAgentIds: [],
            remainingRelayHops: 3,
            interruptedByUser: false,
            activeTurn: 3,
            currentRelayHop: 0,
            lastSpeakerAgentId: 'critic',
          },
      speakerAttributionCount: 3,
      createdAt: iso(95),
      updatedAt: iso(2),
    }

    const room2: LoungeRoomSummary = {
      sessionId: 'room-doc-polish',
      groupId: 'grp_docs0002',
      title: isZh ? '文档润色间' : 'Documentation Desk',
      topic: isZh ? '关闭记忆模式下审校发布说明与接口约定' : 'Review release notes and API docs with memory off',
      state: 'loaded',
      memberAgentIds: ['researcher', 'editor'],
      members: pickMembers(['researcher', 'editor']),
      maxRelayHops: 2,
      routingMode: 'round_robin',
      memoryMode: 'incognito',
      memoryModeLocked: false,
      hideHumanIdentity: false,
      ...resolveMockRoomIdentity(
        'product-morgan',
        mockUserPersonas,
        mockDefaultUserPersonaId,
        mockFallbackHumanName,
      ),
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 2,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
      },
      speakerAttributionCount: 0,
      createdAt: iso(180),
      updatedAt: iso(35),
    }

    const room3: LoungeRoomSummary = {
      sessionId: 'room-cold-archive',
      groupId: 'grp_cold0003',
      title: isZh ? '季度复盘档案' : 'Quarterly Retrospective',
      topic: isZh ? '已落盘的冷房间示例，点击后按需唤醒' : 'Persisted cold room activated on demand',
      state: 'indexed',
      memberAgentIds: ['architect', 'researcher', 'critic', 'editor'],
      members: pickMembers(['architect', 'researcher', 'critic', 'editor']),
      maxRelayHops: 4,
      routingMode: 'mention_only',
      memoryMode: 'readonly',
      memoryModeLocked: true,
      hideHumanIdentity: false,
      ...resolveMockRoomIdentity(
        undefined,
        mockUserPersonas,
        mockDefaultUserPersonaId,
        mockFallbackHumanName,
      ),
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: 4,
        interruptedByUser: false,
        activeTurn: 6,
        currentRelayHop: 0,
        lastSpeakerAgentId: 'editor',
      },
      speakerAttributionCount: 6,
      createdAt: iso(1440),
      updatedAt: iso(320),
    }

    const arch = profileById.get('architect')!
    const res = profileById.get('researcher')!
    const crit = profileById.get('critic')!

    const room1Messages: LoungeMessage[] = [
      {
        id: 'mock-msg-compact-1',
        seq: 10,
        role: 'compaction',
        text: isZh
          ? '此前 6 轮讨论确认了三项共识：\n- 群聊房间复用标准会话持久化，但单独屏蔽单聊侧栏归属；\n- 每位成员发言前仅在内存投影阶段只读召回自身长期记忆，不回写；\n- 压缩纪要统一采用第三人称中性记录，自动剔除所有私有召回和推理片段。'
          : 'Summary of 6 earlier turns:\n- Group rooms reuse durable session storage while remaining isolated from single-chat drawers.\n- Each speaker performs ephemeral read-only personal recall during projection without writing back.\n- Compaction digests use neutral third-person notes and strip all private recalls and reasoning.',
        createdAt: nowMs - 40 * 60_000,
      },
      {
        id: 'mock-msg-user-1',
        seq: 11,
        role: 'user',
        text: isZh
          ? '@Architect @Critic 我们准备接入独立房间 SSE 流来绕过 150ms 节流，请给出一份最小可落地的增量归属方案，并检查中止竞态。'
          : '@Architect @Critic We are adding a dedicated per-room SSE stream to bypass the 150ms throttle. Propose a minimal delta attribution model and check interrupt races.',
        attachments: [
          {
            id: 'mock-att-spec',
            kind: 'file',
            name: 'relay-contract.md',
            mimeType: 'text/markdown',
            sizeBytes: 1842,
            textPreview: '# Relay Stream Contract — attemptId + agentId binding',
          },
        ],
        createdAt: nowMs - 14 * 60_000,
      },
      {
        id: 'mock-msg-arch-1',
        seq: 12,
        role: 'assistant',
        text: createSampleCodeMessage(isZh),
        createdAt: nowMs - 12 * 60_000,
        speaker: {
          agentId: arch.agentId,
          displayName: arch.displayName,
          accentColor: arch.accentColor,
          relayHop: 1,
          turn: 2,
          provider: 'openai',
          model: 'gpt-5.2',
          recallSummary: [
            {
              itemId: 'mem_arch_01',
              sinceDate: '2026-11-28',
              sourceKind: 'session',
              summary: isZh
                ? '群聊流式草稿按 attemptId + agentId 双键归属，防止快切跨人串台'
                : 'Key live drafts by attemptId + agentId to avoid cross-speaker bleed',
            },
            {
              itemId: 'mem_arch_02',
              sinceDate: '2026-12-01',
              sourceKind: 'manual',
              summary: isZh
                ? '冷房间按需唤醒后再绑定 SSE 实时流'
                : 'Wake indexed rooms before attaching per-room SSE stream',
            },
          ],
        },
      },
      {
        id: 'mock-msg-res-1',
        seq: 13,
        role: 'assistant',
        text: isZh
          ? '实测在连续两跳交接间隔小于 `90ms` 时，共享主题节流确实会把上一位发言者的尾帧和下一位首帧合并。独立房间流参考 [EventSource 规范](https://html.spec.whatwg.org/multipage/server-sent-events.html) 按帧直推后，端到端首字延迟稳定在 **35ms** 以内。'
          : 'Measured handoffs under `90ms` confirmed that shared-topic throttling coalesces tail and head frames across speakers. Direct per-room streaming per the [Server-Sent Events spec](https://html.spec.whatwg.org/multipage/server-sent-events.html) keeps first-token latency under **35ms**.',
        createdAt: nowMs - 9 * 60_000,
        speaker: {
          agentId: res.agentId,
          displayName: res.displayName,
          accentColor: res.accentColor,
          relayHop: 2,
          turn: 2,
          provider: 'anthropic',
          model: 'claude-sonnet-4',
          recallSummary: [
            {
              itemId: 'mem_res_04',
              sinceDate: '2026-11-30',
              sourceKind: 'session',
              summary: isZh
                ? '150ms 共享节流会在 <90ms 交接时合并相邻发言帧'
                : '150ms shared throttle coalesces handoffs under 90ms',
            },
          ],
        },
      },
      {
        id: 'mock-msg-crit-1',
        seq: 14,
        role: 'assistant',
        text: isZh
          ? '> 中止竞态需要注意两点：\n\n1. `stop_relay` 后仍可能收到一条尾部 `stream_end(interrupted: true)`，草稿应保留直到 `message_committed` 落盘，避免画面闪烁。\n2. 手动执行中性压缩前必须校验 `thinkingAgentId === null && queuedAgentIds.length === 0`，否则返回 `409 APSIS_GROUP_BUSY`。'
          : '> Two edge cases to guard on interrupts:\n\n1. A trailing `stream_end(interrupted: true)` can arrive right after `stop_relay`; keep the draft visible until `message_committed` arrives to prevent flicker.\n2. Manual neutral compaction must reject active relays with `409 APSIS_GROUP_BUSY`.',
        createdAt: nowMs - 5 * 60_000,
        speaker: {
          agentId: crit.agentId,
          displayName: crit.displayName,
          accentColor: crit.accentColor,
          relayHop: 3,
          turn: 2,
          provider: 'deepseek',
          model: 'deepseek-reasoner',
        },
      },
    ]

    const liveDrafts: LoungeLiveDraft[] = isStreamingScenario
      ? [
          {
            attemptId: 'mock-att-live-1',
            sessionId: room1.sessionId,
            agentId: res.agentId,
            displayName: res.displayName,
            accentColor: res.accentColor,
            relayHop: 1,
            reasoning: isZh
              ? '正在比对冷房间唤醒与实时订阅的先后顺序，确保不会漏掉首条 relay_phase 事件…'
              : 'Comparing cold-room activation ordering against SSE attachment to ensure zero missed relay_phase events…',
            text: isZh
              ? '补充一条边界建议：当房间从 `indexed` 状态被唤醒时，先等待 `open_group` 返回 `loaded` 后再建立房间实时流，同时保持 `get_messages` 的乐观去重逻辑，这样即使首条消息紧随其后也不会出现重复气泡。'
              : 'One additional guard: when activating a cold `indexed` room, await `open_group` before attaching the per-room SSE stream while keeping optimistic deduplication active in `get_messages`…',
            startedAt: nowMs - 8_000,
          },
        ]
      : []

    return {
      available: true,
      roomsAuthoritative: true,
      memoryConnected: true,
      defaultRoutingMode: 'mention_and_judge',
      defaultMaxRelayHops: 3,
      humanDisplayName: mockFallbackHumanName,
      interruptActiveStreamOnUserMessage: true,
      enablePerTurnMemoryRecall: true,
      sharePublicFactsInGroup: true,
      rooms: [room1, room2, room3],
      availableProfiles: profiles,
      userPersonas: mockUserPersonas,
      defaultUserPersonaId: mockDefaultUserPersonaId,
      activeRoomId: scenario === 'create-room' ? null : room1.sessionId,
      timelines: {
        [room1.sessionId]: {
          sessionId: room1.sessionId,
          messages: room1Messages,
          liveDrafts,
          hasMore: true,
          nextBeforeSeq: 10,
          loading: false,
          loadingOlder: false,
          streamConnected: true,
          error: null,
        },
        [room2.sessionId]: {
          sessionId: room2.sessionId,
          messages: [],
          liveDrafts: [],
          hasMore: false,
          nextBeforeSeq: null,
          loading: false,
          loadingOlder: false,
          streamConnected: true,
          error: null,
        },
      },
      lastError: null,
    }
  }

  const stateBox = createBox<LoungeSnapshot>(makeInitialState())

  const updateState = (updater: (prev: LoungeSnapshot) => LoungeSnapshot): void => {
    if (!disposed) {
      stateBox.set(updater(stateBox.get()))
    }
  }

  const openRoom = async (sessionId: string): Promise<LoungeRoomSummary> => {
    const norm = normalizeApsisSessionId(sessionId)
    let found: LoungeRoomSummary | undefined
    updateState(prev => {
      const nextRooms = prev.rooms.map(room => {
        if (normalizeApsisSessionId(room.sessionId) !== norm) return room
        const activated: LoungeRoomSummary = { ...room, state: 'loaded' }
        found = activated
        return activated
      })
      const existingTimeline = prev.timelines[sessionId]
      return {
        ...prev,
        rooms: nextRooms,
        timelines: existingTimeline
          ? prev.timelines
          : {
              ...prev.timelines,
              [sessionId]: { ...createEmptyTimeline(sessionId), streamConnected: true },
            },
      }
    })
    if (!found) {
      const err = new Error(`Group room "${sessionId}" not found`) as Error & { code?: string }
      err.code = 'APSIS_GROUP_NOT_FOUND'
      throw err
    }
    return found
  }

  let mockSelectGen = 0

  const selectRoom = async (
    sessionId: string | null,
    _options?: { readonly forceRefresh?: boolean },
  ): Promise<void> => {
    if (disposed) return
    const gen = ++mockSelectGen
    if (!sessionId) {
      updateState(prev => ({ ...prev, activeRoomId: null }))
      return
    }
    const norm = normalizeApsisSessionId(sessionId)
    const target = stateBox.get().rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    const resolvedId = target?.sessionId ?? sessionId
    updateState(prev => ({
      ...prev,
      activeRoomId: resolvedId,
      timelines: prev.timelines[resolvedId]
        ? prev.timelines
        : {
            ...prev.timelines,
            [resolvedId]: {
              ...createEmptyTimeline(resolvedId),
              streamConnected: true,
            },
          },
    }))
    if (target?.state === 'indexed') {
      await api.openRoom(target.sessionId)
      if (disposed || mockSelectGen !== gen) return
    }
  }

  const loadMessages = async (sessionId: string): Promise<void> => {
    updateState(prev => {
      if (prev.timelines[sessionId]) return prev
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [sessionId]: { ...createEmptyTimeline(sessionId), streamConnected: true },
        },
      }
    })
  }

  const loadEarlierMessages = async (sessionId: string): Promise<void> => {
    const curLocale = localeBox.get()
    const zh = curLocale === 'zh'
    const arch = profileById.get('architect')!
    updateState(prev => {
      const tl = prev.timelines[sessionId]
      if (!tl || !tl.hasMore) return prev
      const earlier: LoungeMessage[] = [
        {
          id: `mock-earlier-u-${String(++nextMsgSeq)}`,
          seq: 1,
          role: 'user',
          text: zh
            ? '先对齐一下群聊房间和单聊侧栏的隔离规则吧。'
            : 'Let us align on isolation rules between group rooms and single-chat drawers first.',
          createdAt: nowMs - 75 * 60_000,
        },
        {
          id: `mock-earlier-a-${String(++nextMsgSeq)}`,
          seq: 2,
          role: 'assistant',
          text: zh
            ? '群聊会话标记为 `group` 并在侧栏过滤层直接排除，确保不会泄漏到默认角色的单聊列表中。'
            : 'Group sessions carry the `group` reason and are filtered out of single-character drawers so they never leak into the default profile list.',
          createdAt: nowMs - 72 * 60_000,
          speaker: {
            agentId: arch.agentId,
            displayName: arch.displayName,
            accentColor: arch.accentColor,
            relayHop: 1,
            turn: 1,
          },
        },
      ]
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...earlier, ...tl.messages]),
            hasMore: false,
            nextBeforeSeq: null,
          },
        },
      }
    })
  }

  const createRoom = async (
    input: LoungeCreateInput,
    createOpts?: { readonly shouldActivate?: () => boolean },
  ): Promise<LoungeRoomSummary> => {
    const distinctIds = [...new Set(input.memberAgentIds.filter(id => profileById.has(id)))]
    if (distinctIds.length < LOUNGE_MIN_MEMBERS) {
      const err = new Error('At least 2 members are required') as Error & { code?: string }
      err.code = 'APSIS_GROUP_BAD_REQUEST'
      throw err
    }
    const id = `room-mock-${String(++nextRoomSeq)}`
    const maxHops = clampRelayHops(input.maxRelayHops, 3)
    const createdAt = new Date(nowMs).toISOString()
    const currentSnap = stateBox.get()
    const trimmedPersonaId =
      typeof input.userPersonaId === 'string' && input.userPersonaId.trim()
        ? input.userPersonaId.trim()
        : undefined
    const roomIdentity = resolveMockRoomIdentity(
      trimmedPersonaId,
      currentSnap.userPersonas,
      currentSnap.defaultUserPersonaId,
      currentSnap.humanDisplayName,
    )
    const room: LoungeRoomSummary = {
      sessionId: id,
      groupId: `grp_mock${String(nextRoomSeq)}`,
      title: input.title?.trim() ?? '',
      topic: input.topic?.trim() ?? '',
      state: 'loaded',
      memberAgentIds: distinctIds,
      members: pickMembers(distinctIds),
      maxRelayHops: maxHops,
      routingMode: normalizeRoutingMode(input.routingMode),
      memoryMode: normalizeMemoryMode(input.memoryMode),
      memoryModeLocked: false,
      hideHumanIdentity: Boolean(input.hideHumanIdentity),
      ...roomIdentity,
      relay: {
        phase: 'idle',
        thinkingAgentId: null,
        activeSpeakerName: null,
        activeAttemptId: null,
        queuedAgentIds: [],
        remainingRelayHops: maxHops,
        interruptedByUser: false,
        activeTurn: 0,
        currentRelayHop: 0,
        lastSpeakerAgentId: null,
      },
      speakerAttributionCount: 0,
      createdAt,
      updatedAt: createdAt,
    }

    const shouldActivate = createOpts?.shouldActivate ? createOpts.shouldActivate() : true
    if (shouldActivate) {
      mockSelectGen += 1
    }
    updateState(prev => ({
      ...prev,
      rooms: [room, ...prev.rooms],
      activeRoomId: shouldActivate ? room.sessionId : prev.activeRoomId,
      timelines: {
        ...prev.timelines,
        [room.sessionId]: { ...createEmptyTimeline(room.sessionId), streamConnected: true },
      },
    }))
    return room
  }

  const updateRoom = async (input: LoungeRosterUpdateInput): Promise<LoungeRoomSummary> => {
    const norm = normalizeApsisSessionId(input.sessionId)
    let updated: LoungeRoomSummary | undefined
    updateState(prev => {
      const nextRooms = prev.rooms.map(room => {
        if (normalizeApsisSessionId(room.sessionId) !== norm) return room
        const nextMemberIds =
          input.memberAgentIds !== undefined
            ? [...new Set(input.memberAgentIds.filter(id => profileById.has(id)))]
            : [...room.memberAgentIds]
        if (nextMemberIds.length < LOUNGE_MIN_MEMBERS) {
          const err = new Error('At least 2 members are required') as Error & { code?: string }
          err.code = 'APSIS_GROUP_BAD_REQUEST'
          throw err
        }
        const nextMaxHops =
          input.maxRelayHops !== undefined
            ? clampRelayHops(input.maxRelayHops, room.maxRelayHops)
            : room.maxRelayHops
        const nextQueued = room.relay.queuedAgentIds.filter(id => nextMemberIds.includes(id))
        const nextExplicitPersonaId =
          input.userPersonaId === undefined
            ? room.userPersonaId
            : typeof input.userPersonaId === 'string' && input.userPersonaId.trim()
              ? input.userPersonaId.trim()
              : undefined
        const nextIdentity =
          input.userPersonaId !== undefined
            ? resolveMockRoomIdentity(
                nextExplicitPersonaId,
                prev.userPersonas,
                prev.defaultUserPersonaId,
                prev.humanDisplayName,
              )
            : null
        const {
          userPersonaId: _prevPersonaId,
          effectiveHumanDisplayName: _prevEffectiveName,
          effectiveHumanBio: _prevEffectiveBio,
          effectiveHumanAvatar: _prevEffectiveAvatar,
          resolvedUserPersonaId: _prevResolvedId,
          userPersonaMissing: _prevMissing,
          ...roomWithoutIdentity
        } = room
        const nextRoom: LoungeRoomSummary = {
          ...(nextIdentity ? roomWithoutIdentity : room),
          ...(nextIdentity ?? {}),
          title: input.title !== undefined ? input.title.trim() : room.title,
          topic:
            input.topic !== undefined
              ? input.topic.trim()
              : room.topic,
          memberAgentIds: nextMemberIds,
          members: pickMembers(nextMemberIds),
          maxRelayHops: nextMaxHops,
          routingMode:
            input.routingMode !== undefined
              ? normalizeRoutingMode(input.routingMode, room.routingMode)
              : room.routingMode,
          hideHumanIdentity:
            input.hideHumanIdentity !== undefined
              ? input.hideHumanIdentity
              : room.hideHumanIdentity,
          relay: {
            ...room.relay,
            queuedAgentIds: nextQueued,
            remainingRelayHops: Math.min(room.relay.remainingRelayHops, nextMaxHops),
          },
          updatedAt: new Date(nowMs).toISOString(),
        }
        updated = nextRoom
        return nextRoom
      })
      return { ...prev, rooms: nextRooms }
    })

    if (!updated) {
      const err = new Error(`Group room "${input.sessionId}" not found`) as Error & { code?: string }
      err.code = 'APSIS_GROUP_NOT_FOUND'
      throw err
    }
    return updated
  }

  const sendMessage = async (input: LoungeSendMessageInput): Promise<void> => {
    const trimmed = typeof input.text === 'string' ? input.text.trim() : ''
    const drafts = input.attachments ?? []
    if (!trimmed && drafts.length === 0) return

    const norm = normalizeApsisSessionId(input.sessionId)
    const curLocale = localeBox.get()
    const zh = curLocale === 'zh'

    updateState(prev => {
      const room = prev.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!room) return prev
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      const maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      const userMsg: LoungeMessage = {
        id: `mock-u-${String(++nextMsgSeq)}`,
        seq: maxSeq + 1,
        role: 'user',
        text: trimmed,
        ...(room.effectiveHumanDisplayName
          ? { senderDisplayName: room.effectiveHumanDisplayName }
          : {}),
        ...(drafts.length > 0
          ? {
              attachments: drafts.map(att => ({
                id: att.id,
                kind: att.kind,
                name: att.name,
                mimeType: att.mimeType,
                sizeBytes: att.sizeBytes,
                ...(att.previewUrl ? { previewUrl: att.previewUrl } : {}),
                ...(att.textPreview ? { textPreview: att.textPreview } : {}),
              })),
            }
          : {}),
        createdAt: nowMs,
      }

      // Deterministic mock reply from first mentioned member or first roster member.
      const lower = trimmed.toLowerCase()
      const mentioned = room.members.find(
        m =>
          lower.includes(`@${m.agentId.toLowerCase()}`) ||
          lower.includes(`@${m.displayName.toLowerCase()}`),
      )
      const responder = mentioned ?? room.members[0]!
      const replyMsg: LoungeMessage = {
        id: `mock-a-${String(++nextMsgSeq)}`,
        seq: maxSeq + 2,
        role: 'assistant',
        text: zh
          ? `收到，我这边顺着「${trimmed.slice(0, 48) || '附件内容'}」先整理一个要点方案供大家评审。`
          : `Got it — outlining a concise proposal for "${trimmed.slice(0, 48) || 'the attachment'}" for the room to review.`,
        createdAt: nowMs + 1000,
        speaker: {
          agentId: responder.agentId,
          displayName: responder.displayName,
          accentColor: responder.accentColor,
          relayHop: 1,
          turn: room.relay.activeTurn + 1,
        },
      }

      const nextRoom: LoungeRoomSummary = {
        ...room,
        memoryModeLocked: true,
        speakerAttributionCount: room.speakerAttributionCount + 1,
        relay: {
          ...room.relay,
          phase: 'idle',
          thinkingAgentId: null,
          activeSpeakerName: null,
          activeAttemptId: null,
          queuedAgentIds: [],
          remainingRelayHops: Math.max(0, room.maxRelayHops - 1),
          interruptedByUser: false,
          activeTurn: room.relay.activeTurn + 1,
          currentRelayHop: 1,
          lastSpeakerAgentId: responder.agentId,
        },
        updatedAt: new Date(nowMs + 1000).toISOString(),
      }

      return {
        ...prev,
        rooms: prev.rooms.map(r => (r.sessionId === room.sessionId ? nextRoom : r)),
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, userMsg, replyMsg]),
            liveDrafts: [],
          },
        },
      }
    })
  }

  const stopRelay = async (sessionId: string): Promise<void> => {
    const norm = normalizeApsisSessionId(sessionId)
    updateState(prev => {
      const room = prev.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!room) return prev
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      let maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      const committedPartials: LoungeMessage[] = tl.liveDrafts
        .filter(d => d.text.trim().length > 0)
        .map(d => ({
          id: `mock-int-${String(++nextMsgSeq)}`,
          seq: ++maxSeq,
          role: 'assistant',
          text: d.text,
          ...(d.reasoning ? { reasoning: d.reasoning } : {}),
          createdAt: nowMs,
          interrupted: true,
          speaker: {
            agentId: d.agentId,
            displayName: d.displayName,
            accentColor: d.accentColor,
            ...(d.avatar ? { avatar: d.avatar } : {}),
            relayHop: d.relayHop,
            turn: room.relay.activeTurn,
          },
        }))

      const nextRoom: LoungeRoomSummary = {
        ...room,
        relay: {
          ...room.relay,
          phase: 'idle',
          thinkingAgentId: null,
          activeSpeakerName: null,
          activeAttemptId: null,
          queuedAgentIds: [],
          remainingRelayHops: 0,
          interruptedByUser: true,
        },
      }

      return {
        ...prev,
        rooms: prev.rooms.map(r => (r.sessionId === room.sessionId ? nextRoom : r)),
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, ...committedPartials]),
            liveDrafts: [],
          },
        },
      }
    })
  }

  const retrySpeaker = async (
    sessionId: string,
    opts?: { readonly messageId?: string; readonly agentId?: string },
  ): Promise<ApsisGroupEnqueuedRetryResultLike | void> => {
    const norm = normalizeApsisSessionId(sessionId)
    const zh = localeBox.get() === 'zh'
    let enqueued: ApsisGroupEnqueuedRetryResultLike | undefined
    updateState(prev => {
      const room = prev.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
      if (!room) return prev
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      const failedMsg = opts?.messageId
        ? tl.messages.find(m => m.id === opts.messageId)
        : undefined
      const targetAgentId = opts?.agentId ?? failedMsg?.speaker?.agentId ?? room.members[0]?.agentId
      const responder =
        room.members.find(m => m.agentId === targetAgentId) ??
        (targetAgentId ? profileById.get(targetAgentId) : undefined) ??
        room.members[0]
      if (!responder) return prev
      const maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      const nextTurn = room.relay.activeTurn + 1
      const replyMsg: LoungeMessage = {
        id: `mock-retry-${String(++nextMsgSeq)}`,
        seq: maxSeq + 1,
        role: 'assistant',
        text: zh
          ? '已重新整理回复：刚才的连接抖动已恢复，这里补上完整结论。'
          : 'Retried reply: transient error cleared, here is the complete follow-up.',
        createdAt: nowMs + 1500,
        speaker: {
          agentId: responder.agentId,
          displayName: responder.displayName,
          accentColor: responder.accentColor,
          relayHop: 1,
          turn: nextTurn,
          ...(failedMsg ? { retryOfMessageId: failedMsg.id } : {}),
        },
      }
      enqueued = {
        accepted: true,
        sessionId: room.sessionId,
        turn: nextTurn,
        agentId: responder.agentId,
        ...(failedMsg ? { retryOfMessageId: failedMsg.id } : {}),
        mode: 'direct',
      }
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, replyMsg]),
          },
        },
      }
    })
    return enqueued
  }

  const compactRoom = async (sessionId: string): Promise<ApsisGroupCompactResultLike> => {
    const norm = normalizeApsisSessionId(sessionId)
    const snap = stateBox.get()
    const room = snap.rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    if (!room) {
      const err = new Error(`Group room "${sessionId}" not found`) as Error & { code?: string }
      err.code = 'APSIS_GROUP_NOT_FOUND'
      throw err
    }
    if (room.relay.thinkingAgentId !== null || room.relay.queuedAgentIds.length > 0) {
      const err = new Error('Cannot compact while relay is active') as Error & { code?: string }
      err.code = 'APSIS_GROUP_BUSY'
      throw err
    }

    const zh = localeBox.get() === 'zh'
    let shadowedSeqs: number[] = []
    let compactionId = ''
    updateState(prev => {
      const tl = prev.timelines[room.sessionId] ?? createEmptyTimeline(room.sessionId)
      const maxSeq = tl.messages.reduce((m, msg) => Math.max(m, msg.seq), 0)
      shadowedSeqs = tl.messages.filter(m => m.role !== 'compaction').map(m => m.seq)
      compactionId = `mock-compact-${String(++nextMsgSeq)}`
      const compMsg: LoungeMessage = {
        id: compactionId,
        seq: maxSeq + 1,
        role: 'compaction',
        text: zh
          ? '已将当前房间的历史讨论浓缩为第三人称中性纪要，并保留最近上下文。'
          : 'Earlier room turns were condensed into a neutral third-person digest while preserving recent context.',
        createdAt: nowMs,
      }
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [room.sessionId]: {
            ...tl,
            messages: sortTimelineMessages([...tl.messages, compMsg]),
          },
        },
      }
    })
    return { compacted: true, compactionId, shadowedSeqs }
  }

  const deleteRoom = async (
    sessionId: string,
    deleteOpts?: { readonly archivedSessionIds?: ReadonlySet<string> },
  ): Promise<void> => {
    const norm = normalizeApsisSessionId(sessionId)
    mockSelectGen += 1
    let nextActiveToSelect: string | null = null
    updateState(prev => {
      const nextRooms = prev.rooms.filter(r => normalizeApsisSessionId(r.sessionId) !== norm)
      const nextTimelines = { ...prev.timelines }
      delete nextTimelines[sessionId]
      const isDeletingActive =
        prev.activeRoomId && normalizeApsisSessionId(prev.activeRoomId) === norm
      const archiveSet = deleteOpts?.archivedSessionIds ?? null
      const nextActive = isDeletingActive
        ? (nextRooms.find(r => !isLoungeRoomArchived(r.sessionId, archiveSet))?.sessionId ??
          nextRooms[0]?.sessionId ??
          null)
        : prev.activeRoomId
      if (isDeletingActive && nextActive) {
        nextActiveToSelect = nextActive
      }
      return {
        ...prev,
        rooms: nextRooms,
        activeRoomId: nextActive,
        timelines: nextTimelines,
      }
    })
    if (nextActiveToSelect) {
      await api.selectRoom(nextActiveToSelect).catch(() => {})
    }
  }

  const retainRoom = (
    sessionId: string,
    _options?: LoungeRetainRoomOptions,
  ): LoungeRetainRelease => {
    if (disposed) {
      return Object.assign(() => {}, { setActive: () => {} })
    }
    const trimmed = sessionId.trim()
    const norm = normalizeApsisSessionId(trimmed)
    if (!trimmed || !norm) {
      return Object.assign(() => {}, { setActive: () => {} })
    }
    const target = stateBox.get().rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    if (target?.state === 'indexed') {
      void api.openRoom(target.sessionId).catch(() => {})
    } else if (target) {
      void loadMessages(target.sessionId).catch(() => {})
    }
    let released = false
    const releaseFn = () => {
      if (released) return
      released = true
    }
    return Object.assign(releaseFn, { setActive: () => {} })
  }

  const reconnectRoom = async (sessionId: string): Promise<void> => {
    if (disposed) return
    const trimmed = sessionId.trim()
    const norm = normalizeApsisSessionId(trimmed)
    if (!trimmed || !norm) return
    const target = stateBox.get().rooms.find(r => normalizeApsisSessionId(r.sessionId) === norm)
    const resolvedId = target?.sessionId ?? trimmed
    if (target?.state === 'indexed') {
      await api.openRoom(target.sessionId)
    }
    updateState(prev => {
      const existing = prev.timelines[resolvedId] ?? createEmptyTimeline(resolvedId)
      return {
        ...prev,
        timelines: {
          ...prev.timelines,
          [resolvedId]: {
            ...existing,
            streamConnected: true,
            streamDisconnected: false,
            streamClosed: false,
            streamError: null,
            error: null,
          },
        },
      }
    })
  }

  const api: LoungeAdapter = {
    state: stateBox.observable,
    locale: localeBox.observable,
    setLocale(next) {
      if (!disposed) {
        localeBox.set(next)
      }
    },
    async refresh() {
      // Deterministic mock state is already current.
    },
    selectRoom,
    retainRoom,
    reconnectRoom,
    openRoom,
    loadMessages,
    loadEarlierMessages,
    createRoom,
    clearStreamError(sessionId) {
      const norm = normalizeApsisSessionId(sessionId)
      updateState(prev => {
        const entry = Object.entries(prev.timelines).find(
          ([key]) => normalizeApsisSessionId(key) === norm,
        )
        if (!entry || !entry[1].streamError) return prev
        return {
          ...prev,
          timelines: {
            ...prev.timelines,
            [entry[0]]: { ...entry[1], streamError: null },
          },
        }
      })
    },
    updateRoom,
    sendMessage,
    stopRelay,
    retrySpeaker,
    compactRoom,
    deleteRoom,
    prepareAttachments: prepareLoungeAttachments,
    dispose() {
      if (disposed) return
      disposed = true
      for (const cleanup of [...cleanups].reverse()) {
        cleanup()
      }
      cleanups.length = 0
      stateBox.clear()
      localeBox.clear()
    },
  }

  return api
}
