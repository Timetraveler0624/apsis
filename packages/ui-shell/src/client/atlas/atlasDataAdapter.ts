import {
  scanArtifactsFromSources,
  extractAssistantTextsFromEventSourceSnapshot,
} from '../artifacts/scanner.js'
import {
  normalizeApsisSessionId,
  type ApsisAgentProfileSnapshotLike,
  type ApsisBtwSnapshotLike,
  type ApsisGroupChatSnapshotLike,
  type ApsisMemorySnapshotLike,
  type ApsisTriggersSnapshotLike,
} from '../chat/apsis-stores.js'
import {
  extractWorkspaceLabel,
  isDailyChatSession,
  isHiddenBtwSessionId,
  normalizeHexColorSafe,
  resolveSessionAgentId,
  scoreFuzzyMatch,
  type NavigationCharacterItem,
  type NavigationSessionItem,
} from './atlasAdapterDeps.js'
import {
  MAX_DIRECT_MOONS,
  hashString32,
  orbitBasis,
  pickCelestialHexByKey,
  rgb01ToHex,
  ATLAS_CHROME_RGB,
} from './atlasMath.js'
import type {
  AtlasLens,
  AtlasMoonItem,
  AtlasOrbitMoon,
  AtlasSessionNode,
  AtlasStarSystem,
  AtlasUniverseModel,
  AtlasVec3,
} from './atlasTypes.js'
import {
  aggregateContextMedia,
  extractChangedFilesFromDeliverables,
  formatByteSize,
  normalizeChangedFiles,
  type WingHostChangesSummaryLike,
  type WingSessionEventLike,
  type WingTimelineSnapshotLike,
} from '../wing/wing-model.js'

// P2-04: Leading double-underscore virtual IDs can NEVER collide with any legal partner slug
// (`^[a-z0-9][a-z0-9_-]{0,47}$`), so real partners named `lounge` or `blackhole` stay completely isolated.
export const ATLAS_BLACKHOLE_ID = '__apsis_blackhole__'
export const ATLAS_LOUNGE_SYSTEM_ID = '__apsis_lounge__'
export const ATLAS_UNASSIGNED_WORKSPACE_ID = '__unassigned__'

export interface AtlasWorkspaceDescriptor {
  readonly workspaceId: string
  readonly path?: string
  readonly title?: string
  readonly sessionIds?: readonly string[]
}

export interface BuildAtlasUniverseInput {
  readonly sessions: readonly NavigationSessionItem[]
  readonly characters: readonly NavigationCharacterItem[]
  readonly workspaces?: readonly AtlasWorkspaceDescriptor[]
  readonly agentsSnapshot?: ApsisAgentProfileSnapshotLike | null
  readonly memorySnapshot?: ApsisMemorySnapshotLike | null
  readonly groupChatSnapshot?: ApsisGroupChatSnapshotLike | null
  readonly triggersSnapshot?: ApsisTriggersSnapshotLike | null
  readonly btwSnapshot?: ApsisBtwSnapshotLike | null
  /** Optional hydrated moons cache keyed by normalized session ID. */
  readonly moonsBySessionId?: ReadonlyMap<string, readonly AtlasMoonItem[]>
  /** Optional hydrated short preview snippet keyed by normalized session ID. */
  readonly previewBySessionId?: ReadonlyMap<string, string>
  /** Optional host summaries map for sessions outside `navigationSessions` (e.g. Lounge rooms). */
  readonly hostSessionRunningById?: ReadonlyMap<string, boolean>
  /** Normalized workspace-level archived session IDs (used to classify archived Lounge rooms accurately). */
  readonly archivedSessionIds?: ReadonlySet<string>
  readonly labels: {
    readonly defaultPartnerName: string
    readonly loungeSystemName: string
    readonly loungeSystemDesc: string
    readonly unassignedWorkspaceName: string
    readonly unassignedWorkspaceDesc: string
    readonly blackHoleSystemName: string
    readonly blackHoleSystemDesc: string
    readonly untitledSession: string
    readonly workspaceDescFallback: string
    readonly partnerDescFallback: string
  }
  readonly nowMs?: number
}

// Curated hero 3D star positions guaranteeing balanced visual quadrants and zero sightline overlap
// at default camera yaw=0.36, pitch=0.37 (matching approved 03_star_atlas_3d_demo.html).
const HERO_STAR_SLOTS: readonly AtlasVec3[] = Object.freeze([
  [-86, 28, 44],
  [118, -22, -48],
  [-144, -24, -108],
  [44, 48, -148],
  [-156, 30, 76],
  [92, 42, -112],
])

const LOUNGE_HUB_POS: AtlasVec3 = [-2, -10, -24]

/**
 * Deterministically assigns well-separated 3D positions for arbitrary numbers of Star Systems,
 * reserving a subtle central-foreground hub for Lounge and placing the Black Hole cleanly in
 * the outer-right celestial quadrant without collisions.
 */
export function placeStarSystemsIn3D(
  ids: readonly { readonly id: string; readonly isLounge?: boolean }[],
): {
  readonly positions: ReadonlyMap<string, AtlasVec3>
  readonly blackHolePos: AtlasVec3
} {
  const positions = new Map<string, AtlasVec3>()
  let regularIdx = 0
  let maxRadius = 165

  for (const item of ids) {
    if (item.isLounge) {
      positions.set(item.id, LOUNGE_HUB_POS)
      continue
    }
    if (regularIdx < HERO_STAR_SLOTS.length) {
      const slot = HERO_STAR_SLOTS[regularIdx]!
      positions.set(item.id, slot)
      maxRadius = Math.max(maxRadius, Math.hypot(slot[0], slot[2]))
    } else {
      const extraIdx = regularIdx - HERO_STAR_SLOTS.length
      const goldenAngle = 2.399963229728653
      const angle = extraIdx * goldenAngle + 0.65
      const ringRadius = 178 + Math.floor(extraIdx / 5) * 64 + (extraIdx % 5) * 10
      const altSign = extraIdx % 2 === 0 ? 1 : -1
      const y = altSign * (18 + ((extraIdx * 17) % 34))
      const pos: AtlasVec3 = [
        Math.round(Math.cos(angle) * ringRadius),
        y,
        Math.round(Math.sin(angle) * ringRadius) - 24,
      ]
      positions.set(item.id, pos)
      maxRadius = Math.max(maxRadius, Math.hypot(pos[0], pos[2]))
    }
    regularIdx += 1
  }

  // Keep Black Hole in its signature right-foreground quadrant, gracefully expanding if galaxy grows large.
  const bhScale = maxRadius > 205 ? maxRadius / 185 : 1
  const blackHolePos: AtlasVec3 = [
    Math.round(156 * bhScale),
    16,
    Math.round(92 * bhScale),
  ]

  return { positions, blackHolePos }
}

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|mkv|avi|m4v|ogv)$/i
const SVG_EXT_RE = /\.svg$/i
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|avif|ico)$/i
const ATLAS_PREVIEW_MAX_CHARS = 120
const ATLAS_PARTICIPANT_NAMES_SYM = Symbol('apsis.atlas.participantNames')

interface AtlasSessionNodeWithSearchNames extends AtlasSessionNode {
  readonly [ATLAS_PARTICIPANT_NAMES_SYM]?: readonly string[]
}

/**
 * Strips raw Markdown formatting (`**bold**`, `*italic*`, `` `code` ``, `# headings`,
 * `[text](url)`, `> quotes`, fenced ticks, and unclosed emphasis markers left by upstream
 * truncation) and caps length cleanly so Atlas tooltips never show raw Markdown tokens.
 */
export function sanitizeAtlasPreviewText(
  raw: string | null | undefined,
  maxChars = ATLAS_PREVIEW_MAX_CHARS,
): string {
  if (!raw || typeof raw !== 'string') return ''
  let text = raw
    // Remove fenced code block markers while preserving inner snippet text
    .replace(/```[a-zA-Z0-9_-]*[ \t]*/g, ' ')
    // Markdown images `![alt](url)` -> alt
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Markdown links `[label](url)` -> label
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Leading blockquote markers `> ` first so quoted headings (`> ### Title`) also strip cleanly
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
    // Leading heading hashes `# `, `## `, ...
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    // Paired inline code
    .replace(/`([^`]*)`/g, '$1')
    // Paired bold/strikethrough (`**...**`, `__...__`, `~~...~~`)
    .replace(/\*\*([^*]+?)\*\*/g, '$1')
    .replace(/__([^_]+?)__/g, '$1')
    .replace(/~~([^~]+?)~~/g, '$1')
    // Paired italic (`*text*` without matching `2 * 3` arithmetic)
    .replace(/(^|[\s(（【「『“"'，。！？、；：])\*([^\s*](?:[^*]*?[^\s*])?)\*(?=[\s.,!?;:)\]}）】，。！？、；：]|$)/g, '$1$2')
    // Dangling unclosed emphasis/backtick markers left behind by truncated previews
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/(^|\s)\*(?=\S)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

  if (maxChars > 1 && text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1).trimEnd()}…`
  }
  return text
}

function isSessionIdArchived(
  archivedSessionIds: ReadonlySet<string> | undefined,
  rawId: string,
  normId: string,
): boolean {
  if (!archivedSessionIds || archivedSessionIds.size === 0) return false
  return archivedSessionIds.has(normId) || archivedSessionIds.has(rawId)
}

function resolveGroupRoomSessionId(room: unknown): string {
  if (!room || typeof room !== 'object') return ''
  const rec = room as { readonly sessionId?: unknown; readonly id?: unknown }
  if (typeof rec.sessionId === 'string' && rec.sessionId.trim()) return rec.sessionId.trim()
  if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim()
  return ''
}

function isLoungeRoomBusy(
  room: NonNullable<ApsisGroupChatSnapshotLike['groups']>[number],
  hostSessionRunningById?: ReadonlyMap<string, boolean>,
): boolean {
  const relay = room?.relay
  const norm = normalizeApsisSessionId(resolveGroupRoomSessionId(room))
  return (
    Boolean(relay?.thinkingAgentId) ||
    Boolean(relay?.activeAttemptId) ||
    (relay?.phase !== undefined && relay.phase !== 'idle') ||
    (relay?.queuedAgentIds?.length ?? 0) > 0 ||
    (relay?.pendingUserQueueSize ?? 0) > 0 ||
    Boolean(norm && hostSessionRunningById?.get(norm))
  )
}

function takeFirstLines(text: string, maxLines: number): string {
  if (!text || maxLines <= 0) return ''
  let newlines = 0
  let pos = 0
  while (newlines < maxLines) {
    const idx = text.indexOf('\n', pos)
    if (idx === -1) return text
    newlines += 1
    if (newlines === maxLines) {
      return text.slice(0, idx)
    }
    pos = idx + 1
  }
  return text
}

function isUnpreviewableOrBinary(item: AtlasMoonItem): boolean {
  return Boolean(item.binary || item.oversized)
}

/**
 * Extracts real session Artifact Moons from DSH session events (`eventSource` or cold `remote.session.page` records):
 * 1. Session Artifacts (HTML / SVG / Mermaid / React / Markdown) via `scanArtifactsFromSources`
 * 2. Image & Video media attachments via `aggregateContextMedia`
 * 3. Modified / created code & document files via `extractChangedFilesFromDeliverables` + `normalizeChangedFiles`
 */
export function extractSessionMoonsFromEvents(input: {
  readonly sessionId: string
  readonly eventSourceSnapshot?: unknown
  readonly rawEvents?: readonly WingSessionEventLike[]
  readonly timeline?: WingTimelineSnapshotLike | null
  readonly summariesBySeq?:
    | Readonly<Record<number, WingHostChangesSummaryLike>>
    | ReadonlyMap<number, WingHostChangesSummaryLike>
    | null
  readonly labels?: {
    readonly artifactDetail?: string
    readonly mediaDetail?: string
    readonly fileModifiedDetail?: string
    readonly artifactLines?: (count: number) => string
    readonly fileStatusLabels?: Readonly<Partial<Record<'modified' | 'added' | 'deleted', string>>>
  }
}): readonly AtlasMoonItem[] {
  const { sessionId } = input
  const rawEvents: WingSessionEventLike[] = []
  const replacedRanges: Array<{ readonly startSeq: number; readonly endSeq: number }> = []

  const collectEvent = (entry: unknown): void => {
    if (!entry || typeof entry !== 'object') return
    const rec = entry as { readonly type?: unknown; readonly event?: unknown }
    const isTransient = rec.type === 'transient'
    const ev = (rec.event && typeof rec.event === 'object' ? rec.event : entry) as WingSessionEventLike & {
      readonly surfaceOp?: { readonly op?: unknown; readonly startSeq?: unknown; readonly endSeq?: unknown }
    }
    if (!ev || typeof ev !== 'object') return
    if (!isTransient && ev.surfaceOp && typeof ev.surfaceOp === 'object') {
      const op = ev.surfaceOp
      if (
        op.op === 'replace' &&
        typeof op.startSeq === 'number' &&
        Number.isFinite(op.startSeq) &&
        typeof op.endSeq === 'number' &&
        Number.isFinite(op.endSeq)
      ) {
        replacedRanges.push({ startSeq: op.startSeq, endSeq: op.endSeq })
      }
    }
    rawEvents.push(ev)
  }

  if (Array.isArray(input.rawEvents)) {
    for (const ev of input.rawEvents) collectEvent(ev)
  } else if (input.eventSourceSnapshot && typeof input.eventSourceSnapshot === 'object') {
    const snap = input.eventSourceSnapshot as {
      readonly entries?: readonly unknown[]
      readonly events?: readonly unknown[]
    }
    if (Array.isArray(snap.entries)) {
      for (const entry of snap.entries) collectEvent(entry)
    } else if (Array.isArray(snap.events)) {
      for (const ev of snap.events) collectEvent(ev)
    }
  }

  const effectiveEvents: WingSessionEventLike[] =
    replacedRanges.length === 0
      ? rawEvents
      : rawEvents.filter(ev => {
          const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : undefined
          if (seq === undefined) return true
          return !replacedRanges.some(r => seq >= r.startSeq && seq <= r.endSeq)
        })

  const moons: AtlasMoonItem[] = []
  if (effectiveEvents.length === 0 && !input.timeline && !input.summariesBySeq) {
    return moons
  }
  const seenKeys = new Set<string>()

  // 1. Session Artifacts (fenced HTML / SVG / Mermaid / React / substantial Markdown)
  // Always scan strictly effective (non-replaced) events so compacted/replaced turns never resurface as moons.
  const assistantTexts = extractAssistantTextsFromEventSourceSnapshot({ events: effectiveEvents })
  const scanned = scanArtifactsFromSources(assistantTexts)
  for (const group of scanned.groups) {
    const entry = group.latest
    const key = `artifact:${group.groupKey}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const snippetLines = takeFirstLines(entry.code, 14)
    const linesLabel = input.labels?.artifactLines
      ? input.labels.artifactLines(entry.lineCount)
      : `${String(entry.lineCount)}L`
    moons.push({
      id: `moon-art-${entry.id}`,
      sessionId,
      type: 'artifact',
      name: entry.title,
      detail: `${entry.kind.toUpperCase()} · v${String(entry.version)} · ${linesLabel}`,
      snippet: snippetLines,
      artifactKind: entry.kind,
      artifactLang: entry.lang,
      artifactEntry: entry,
    })
  }

  // 2. Modified / created code & workspace files
  const rawChangedFiles = extractChangedFilesFromDeliverables({
    timeline: input.timeline ?? null,
    events: effectiveEvents,
    summariesBySeq: input.summariesBySeq ?? null,
  })
  const changedFiles = normalizeChangedFiles(rawChangedFiles)
  for (const file of changedFiles) {
    const normalizedPath = file.path.replace(/\\/g, '/')
    const key = `file:${normalizedPath.toLowerCase()}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)

    const isVideo = VIDEO_EXT_RE.test(file.basename)
    const isSvg = !file.binary && SVG_EXT_RE.test(file.basename)
    const isImage = !isSvg && IMAGE_EXT_RE.test(file.basename)
    const moonType: 'video' | 'image' | 'artifact' | 'code' = isVideo
      ? 'video'
      : isSvg
        ? 'artifact'
        : isImage
          ? 'image'
          : 'code'
    const statusSymbols: Readonly<Record<'modified' | 'added' | 'deleted', string>> = {
      added: '+',
      deleted: '-',
      modified: '±',
    }
    const statusLabel =
      input.labels?.fileStatusLabels?.[file.status] ??
      (file.status === 'modified' && input.labels?.fileModifiedDetail
        ? input.labels.fileModifiedDetail
        : statusSymbols[file.status])
    const diffStat =
      file.added > 0 || file.deleted > 0 ? `+${String(file.added)}/-${String(file.deleted)}` : statusLabel
    const dirPrefix = file.directory ? `${file.directory} · ` : ''
    moons.push({
      id: `moon-file-${hashString32(`${sessionId}:${normalizedPath}`).toString(16)}`,
      sessionId,
      type: moonType,
      name: file.basename,
      detail: `${dirPrefix}${diffStat}`,
      filePath: file.path,
      addedLines: file.added,
      deletedLines: file.deleted,
      fileStatus: file.status,
      ...(isSvg ? { artifactKind: 'svg' as const, artifactLang: 'svg' } : {}),
      ...(file.binary ? { binary: true } : {}),
      ...(file.oversized ? { oversized: true } : {}),
    })
  }

  // 3. Context media attachments (images, videos, attached files)
  const mediaItems = aggregateContextMedia(effectiveEvents)
  for (const media of mediaItems) {
    const normPath = (media.path ?? media.name).replace(/\\/g, '/').toLowerCase()
    const key = media.path ? `file:${normPath}` : `media:${media.mediaKind}:${normPath}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)

    const isVideo =
      VIDEO_EXT_RE.test(media.name) ||
      Boolean(media.mimeType && media.mimeType.toLowerCase().startsWith('video/'))
    const isSvgFile =
      Boolean(media.path) &&
      !media.thumbnailUrl &&
      (SVG_EXT_RE.test(media.name) ||
        SVG_EXT_RE.test(media.path!) ||
        media.mimeType?.toLowerCase() === 'image/svg+xml')
    const isImage =
      !isSvgFile &&
      (media.mediaKind === 'image' ||
        IMAGE_EXT_RE.test(media.name) ||
        Boolean(media.mimeType && media.mimeType.toLowerCase().startsWith('image/')))
    const moonType: 'video' | 'image' | 'artifact' | 'code' = isVideo
      ? 'video'
      : isSvgFile
        ? 'artifact'
        : isImage
          ? 'image'
          : 'code'
    const sizeLabel = formatByteSize(media.sizeBytes)
    const detailParts = [media.mimeType ?? media.language, sizeLabel].filter(Boolean)

    moons.push({
      id: `moon-media-${hashString32(`${sessionId}:${media.id}`).toString(16)}`,
      sessionId,
      type: moonType,
      name: media.name,
      detail: detailParts.join(' · ') || input.labels?.mediaDetail || '',
      ...(isSvgFile ? { artifactKind: 'svg' as const, artifactLang: 'svg' } : {}),
      ...(media.thumbnailUrl ? { thumbnailUrl: media.thumbnailUrl } : {}),
      ...(media.mimeType ? { mimeType: media.mimeType } : {}),
      ...(media.path ? { filePath: media.path } : {}),
    })
  }

  return moons
}

/**
 * Organizes a session's moons into orbital rings:
 * - Up to `MAX_DIRECT_MOONS` (6) previewable items occupy clean individual inclined orbits.
 * - Any overflow items AND any binary/oversized unpreviewable items are gathered into the
 *   furthest outermost satellite (`type: 'cluster'`, `isCluster: true`).
 */
export function buildSessionOrbitMoons(
  sessionId: string,
  rawMoons: readonly AtlasMoonItem[],
  clusterLabelFn?: (count: number) => { readonly name: string; readonly detail: string },
): readonly AtlasOrbitMoon[] {
  if (!rawMoons || rawMoons.length === 0) return []

  const previewable: AtlasMoonItem[] = []
  const deferredToCluster: AtlasMoonItem[] = []
  for (const item of rawMoons) {
    if (item.isCluster) continue
    if (isUnpreviewableOrBinary(item)) {
      deferredToCluster.push(item)
    } else {
      previewable.push(item)
    }
  }

  const direct = previewable.slice(0, MAX_DIRECT_MOONS)
  const overflow = [...previewable.slice(MAX_DIRECT_MOONS), ...deferredToCluster]

  const orbitMoons: AtlasOrbitMoon[] = direct.map((art, i) => {
    const inc = (i % 2 === 0 ? 1 : -1) * (0.20 + (i % 3) * 0.13)
    const node = i * 1.18 + 0.35
    return {
      ...art,
      sessionId,
      isCluster: false,
      radius: 1.55 + i * 0.34,
      angle0: (i * 2.39996) % (Math.PI * 2),
      speed: 0.16 / (1 + i * 0.28),
      basis: orbitBasis(inc, node),
    }
  })

  if (overflow.length > 0) {
    const farIdx = orbitMoons.length
    const labels = clusterLabelFn
      ? clusterLabelFn(overflow.length)
      : {
          name: `More artifacts (+${String(overflow.length)})`,
          detail: `${String(overflow.length)} items`,
        }
    orbitMoons.push({
      id: `${sessionId}-overflow-cluster`,
      sessionId,
      type: 'cluster',
      name: labels.name,
      detail: labels.detail,
      isCluster: true,
      items: overflow,
      radius: 1.75 + farIdx * 0.36 + 0.25,
      angle0: 4.1,
      speed: 0.045,
      basis: orbitBasis(-0.26, 2.4),
    })
  }

  return orbitMoons
}

function parseTimestampMs(raw: string | number | undefined, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return fallback
}

/**
 * Projects live DSH sessions, agent profiles, workspaces, Lounge rooms, triggers, and archived IDs
 * into a unified continuous-space 3D `AtlasUniverseModel`.
 */
export function buildAtlasUniverseModel(input: BuildAtlasUniverseInput): AtlasUniverseModel {
  const nowMs = input.nowMs ?? Date.now()
  const { labels } = input

  // 1. Partner Star Systems (real agent profiles + dynamic Lounge star hub if any rooms exist)
  const partnerDescriptors: Array<{
    readonly id: string
    readonly name: string
    readonly color: string
    readonly desc: string
    readonly isLounge?: boolean
    readonly presence?: NavigationCharacterItem['presence']
    readonly avatar?: string
  }> = []

  const seenPartnerIds = new Set<string>()
  const profiles = input.agentsSnapshot?.profiles ?? []
  const charById = new Map(input.characters.map(c => [c.agentId, c]))

  for (const char of input.characters) {
    if (!char.agentId || seenPartnerIds.has(char.agentId)) continue
    seenPartnerIds.add(char.agentId)
    const color = normalizeHexColorSafe(char.accentColor) ?? pickCelestialHexByKey(char.agentId)
    partnerDescriptors.push({
      id: char.agentId,
      name: char.displayName || char.agentId,
      color,
      desc: char.bio?.trim() || labels.partnerDescFallback,
      presence: char.presence,
      ...(char.avatar ? { avatar: char.avatar } : {}),
    })
  }

  for (const prof of profiles) {
    if (!prof?.agentId || seenPartnerIds.has(prof.agentId)) continue
    seenPartnerIds.add(prof.agentId)
    const char = charById.get(prof.agentId)
    const color =
      normalizeHexColorSafe(prof.accentColor ?? char?.accentColor) ??
      pickCelestialHexByKey(prof.agentId)
    partnerDescriptors.push({
      id: prof.agentId,
      name: prof.displayName?.trim() || prof.agentId,
      color,
      desc: prof.bio?.trim() || labels.partnerDescFallback,
      ...(char?.presence ? { presence: char.presence } : {}),
      ...(prof.avatar ? { avatar: prof.avatar } : {}),
    })
  }

  if (partnerDescriptors.length === 0) {
    const defaultId =
      input.agentsSnapshot?.defaultAgentId?.trim() ||
      input.memorySnapshot?.defaultAgentId?.trim() ||
      'default'
    seenPartnerIds.add(defaultId)
    partnerDescriptors.push({
      id: defaultId,
      name: labels.defaultPartnerName,
      color: pickCelestialHexByKey(defaultId),
      desc: labels.partnerDescFallback,
      presence: 'awake',
    })
  }

  const groupRooms = (input.groupChatSnapshot?.groups ?? []).filter(
    (g): g is NonNullable<typeof g> => Boolean(resolveGroupRoomSessionId(g)),
  )
  const activeGroupRooms = groupRooms.filter(room => {
    const rawId = resolveGroupRoomSessionId(room)
    const norm = normalizeApsisSessionId(rawId)
    return Boolean(norm) && !isSessionIdArchived(input.archivedSessionIds, rawId, norm)
  })
  const hasActiveGroupRooms = activeGroupRooms.length > 0
  const hasBusyActiveGroupRoom = activeGroupRooms.some(room =>
    isLoungeRoomBusy(room, input.hostSessionRunningById),
  )
  const loungeColorHex = rgb01ToHex(ATLAS_CHROME_RGB.warmGold)

  if (hasActiveGroupRooms && !seenPartnerIds.has(ATLAS_LOUNGE_SYSTEM_ID)) {
    seenPartnerIds.add(ATLAS_LOUNGE_SYSTEM_ID)
    partnerDescriptors.push({
      id: ATLAS_LOUNGE_SYSTEM_ID,
      name: labels.loungeSystemName,
      color: loungeColorHex,
      desc: labels.loungeSystemDesc,
      isLounge: true,
      presence: hasBusyActiveGroupRoom ? 'busy' : 'awake',
    })
  }

  const placedPartners = placeStarSystemsIn3D(partnerDescriptors)
  const partnerSystems: AtlasStarSystem[] = partnerDescriptors.map(desc => ({
    ...desc,
    pos: placedPartners.positions.get(desc.id) ?? [0, 0, 0],
  }))
  const partnerMap = new Map<string, AtlasStarSystem>(partnerSystems.map(s => [s.id, s]))
  const configuredDefaultPartnerId =
    input.agentsSnapshot?.defaultAgentId?.trim() ||
    input.memorySnapshot?.defaultAgentId?.trim() ||
    ''
  const fallbackPartner =
    (configuredDefaultPartnerId ? partnerMap.get(configuredDefaultPartnerId) : undefined) ??
    partnerMap.get('default') ??
    partnerSystems[0]!

  // 2. Collect real sessions (single-partner sessions + Lounge rooms)
  const workspaceMetaById = new Map<string, { readonly id: string; readonly name: string; readonly path?: string }>()
  for (const ws of input.workspaces ?? []) {
    if (!ws?.workspaceId) continue
    const label = extractWorkspaceLabel(ws.path, ws.title, labels.unassignedWorkspaceName)
    workspaceMetaById.set(ws.workspaceId, {
      id: ws.workspaceId,
      name: label,
      ...(ws.path ? { path: ws.path } : {}),
    })
  }

  const activeSessions: AtlasSessionNode[] = []
  const archivedSessions: AtlasSessionNode[] = []
  const seenSessionNormIds = new Set<string>()

  const unreadTriggerNorms = new Set<string>(
    (input.triggersSnapshot?.unreadSessionIds ?? []).map(id => normalizeApsisSessionId(id)).filter(Boolean),
  )

  for (const raw of input.sessions) {
    if (!raw?.id || raw.blank || raw.isGroup) continue
    if (raw.isSideQuestion || isHiddenBtwSessionId(raw.id, input.btwSnapshot)) continue
    const norm = normalizeApsisSessionId(raw.id)
    if (!norm || seenSessionNormIds.has(norm)) continue
    seenSessionNormIds.add(norm)

    const resolvedAgentId =
      resolveSessionAgentId(raw, input.memorySnapshot, input.agentsSnapshot) ?? fallbackPartner.id
    const partnerSys = partnerMap.get(resolvedAgentId) ?? fallbackPartner

    // Group strictly by canonical Daily Chat vs registered workspace membership so `apsis-chat`
    // and unbound sessions ALWAYS land in Daily Chat instead of leaking into project stars.
    const wsKey = isDailyChatSession(raw)
      ? ATLAS_UNASSIGNED_WORKSPACE_ID
      : raw.workspaceId!.trim()
    const wsMeta = workspaceMetaById.get(wsKey)
    const wsLabel =
      wsKey === ATLAS_UNASSIGNED_WORKSPACE_ID
        ? labels.unassignedWorkspaceName
        : (wsMeta?.name ??
          extractWorkspaceLabel(
            raw.workspacePath ?? raw.cwd,
            raw.workspaceTitle,
            labels.unassignedWorkspaceName,
          ))
    if (wsKey !== ATLAS_UNASSIGNED_WORKSPACE_ID && !workspaceMetaById.has(wsKey)) {
      workspaceMetaById.set(wsKey, {
        id: wsKey,
        name: wsLabel,
        ...((raw.workspacePath ?? raw.cwd) ? { path: (raw.workspacePath ?? raw.cwd)! } : {}),
      })
    }

    const updatedAt = parseTimestampMs(raw.updatedAt ?? raw.createdAt, nowMs)
    const updatedMinutes = Math.max(0, Math.round((nowMs - updatedAt) / 60000))
    const moons = input.moonsBySessionId?.get(norm) ?? []
    const preview = sanitizeAtlasPreviewText(input.previewBySessionId?.get(norm) ?? '')

    const node: AtlasSessionNode = {
      id: raw.id,
      title: raw.title?.trim() || labels.untitledSession,
      partnerId: partnerSys.id,
      partnerName: partnerSys.name,
      partnerColor: partnerSys.color,
      workspaceId: wsKey,
      workspaceName: wsLabel,
      cwd: raw.cwd ?? null,
      updatedAt,
      updatedMinutes,
      pinned: Boolean(raw.pinned),
      streaming: Boolean(raw.running),
      archived: Boolean(raw.archived),
      blank: false,
      isFork: Boolean(raw.isFork),
      isGroup: false,
      isTrigger: Boolean(raw.isTriggerSession),
      hasUnreadTrigger: Boolean(raw.hasUnreadTrigger) || unreadTriggerNorms.has(norm),
      preview,
      moons,
    }

    if (node.archived) {
      archivedSessions.push(node)
    } else {
      activeSessions.push(node)
    }
  }

  // Add real Lounge group rooms into the dedicated `lounge` star system (never mixed into Daily Chat)
  if (groupRooms.length > 0) {
    const profileNameById = new Map<string, string>()
    for (const p of partnerSystems) {
      if (!p.isLounge && !p.isBlackHole) profileNameById.set(p.id, p.name)
    }
    const loungeSys = partnerMap.get(ATLAS_LOUNGE_SYSTEM_ID)
    const loungeSysId = loungeSys?.id ?? ATLAS_LOUNGE_SYSTEM_ID
    const loungeSysName = loungeSys?.name ?? labels.loungeSystemName
    const loungeSysColor = loungeSys?.color ?? loungeColorHex

    for (const room of groupRooms) {
      if (!room?.sessionId) continue
      const norm = normalizeApsisSessionId(room.sessionId)
      if (!norm || seenSessionNormIds.has(norm)) continue
      seenSessionNormIds.add(norm)

      const updatedAt = parseTimestampMs(room.updatedAt ?? room.createdAt, nowMs)
      const updatedMinutes = Math.max(0, Math.round((nowMs - updatedAt) / 60000))
      const isArchivedRoom = isSessionIdArchived(input.archivedSessionIds, room.sessionId, norm)
      const isSpeaking = isLoungeRoomBusy(room, input.hostSessionRunningById)
      const moons = input.moonsBySessionId?.get(norm) ?? []
      const preview = sanitizeAtlasPreviewText(
        input.previewBySessionId?.get(norm) ||
          room.topic?.trim() ||
          labels.loungeSystemDesc,
      )

      const participantIds: string[] = []
      const seenPartIds = new Set<string>()
      for (const id of room.memberAgentIds ?? []) {
        if (id && !seenPartIds.has(id)) {
          seenPartIds.add(id)
          participantIds.push(id)
        }
      }
      const participantNames: string[] = []
      const seenPartNames = new Set<string>()
      const addPartName = (name: string | undefined): void => {
        const clean = name?.trim()
        if (clean && !seenPartNames.has(clean)) {
          seenPartNames.add(clean)
          participantNames.push(clean)
        }
      }
      if (Array.isArray(room.members)) {
        for (const m of room.members) {
          if (m?.agentId && !seenPartIds.has(m.agentId)) {
            seenPartIds.add(m.agentId)
            participantIds.push(m.agentId)
          }
          addPartName(m?.displayName)
          if (m?.agentId) addPartName(profileNameById.get(m.agentId))
        }
      }
      for (const id of participantIds) {
        addPartName(profileNameById.get(id))
      }

      const roomNode: AtlasSessionNodeWithSearchNames = {
        id: room.sessionId,
        title: room.title?.trim() || labels.loungeSystemName,
        partnerId: loungeSysId,
        partnerName: loungeSysName,
        partnerColor: loungeSysColor,
        workspaceId: ATLAS_LOUNGE_SYSTEM_ID,
        workspaceName: labels.loungeSystemName,
        cwd: null,
        updatedAt,
        updatedMinutes,
        pinned: false,
        streaming: isSpeaking,
        archived: isArchivedRoom,
        blank: false,
        isFork: false,
        isGroup: true,
        isTrigger: false,
        hasUnreadTrigger: false,
        preview,
        participants: participantIds,
        moons,
        ...(participantNames.length > 0
          ? { [ATLAS_PARTICIPANT_NAMES_SYM]: participantNames }
          : {}),
      }
      if (isArchivedRoom) {
        archivedSessions.push(roomNode)
      } else {
        activeSessions.push(roomNode)
      }
    }
  }

  // 3. Workspace Star Systems (all registered workspaces + Daily Chat star + dedicated Lounge star when active)
  const latestActivityByWorkspaceId = new Map<string, number>()
  for (const s of activeSessions) {
    const prev = latestActivityByWorkspaceId.get(s.workspaceId) ?? 0
    if (s.updatedAt > prev) {
      latestActivityByWorkspaceId.set(s.workspaceId, s.updatedAt)
    }
  }

  const workspaceDescriptors: Array<{
    readonly id: string
    readonly name: string
    readonly color: string
    readonly desc: string
    readonly isLounge?: boolean
    readonly presence?: NavigationCharacterItem['presence']
    readonly isUnassignedWorkspace?: boolean
    readonly latestTs: number
  }> = []

  for (const ws of workspaceMetaById.values()) {
    workspaceDescriptors.push({
      id: ws.id,
      name: ws.name,
      color: pickCelestialHexByKey(`ws:${ws.id}`),
      desc: ws.path?.trim() || labels.workspaceDescFallback,
      latestTs: latestActivityByWorkspaceId.get(ws.id) ?? 0,
    })
  }

  if (hasActiveGroupRooms) {
    workspaceDescriptors.push({
      id: ATLAS_LOUNGE_SYSTEM_ID,
      name: labels.loungeSystemName,
      color: loungeColorHex,
      desc: labels.loungeSystemDesc,
      isLounge: true,
      presence: hasBusyActiveGroupRoom ? 'busy' : 'awake',
      latestTs: latestActivityByWorkspaceId.get(ATLAS_LOUNGE_SYSTEM_ID) ?? 0,
    })
  }

  const hasUnassigned =
    activeSessions.some(s => s.workspaceId === ATLAS_UNASSIGNED_WORKSPACE_ID) ||
    workspaceDescriptors.length === 0
  if (hasUnassigned) {
    workspaceDescriptors.push({
      id: ATLAS_UNASSIGNED_WORKSPACE_ID,
      name: labels.unassignedWorkspaceName,
      color: pickCelestialHexByKey('ws:daily-space'),
      desc: labels.unassignedWorkspaceDesc,
      isUnassignedWorkspace: true,
      latestTs: latestActivityByWorkspaceId.get(ATLAS_UNASSIGNED_WORKSPACE_ID) ?? 0,
    })
  }

  // Assign 3D spatial seats using a stable deterministic key order (registered workspaces by ID,
  // Daily Chat anchored last, Lounge anchored at LOUNGE_HUB_POS) so archiving all sessions under
  // a workspace NEVER teleports its star or leaves a focused system camera pointing elsewhere.
  const stableWorkspaceSeatOrder = [...workspaceDescriptors].sort((a, b) => {
    const aLounge = Boolean(a.isLounge)
    const bLounge = Boolean(b.isLounge)
    if (aLounge !== bLounge) return aLounge ? 1 : -1
    const aUnassigned = Boolean(a.isUnassignedWorkspace)
    const bUnassigned = Boolean(b.isUnassignedWorkspace)
    if (aUnassigned !== bUnassigned) return aUnassigned ? 1 : -1
    return a.id.localeCompare(b.id)
  })
  const placedWorkspaces = placeStarSystemsIn3D(stableWorkspaceSeatOrder)

  workspaceDescriptors.sort((a, b) => {
    if (b.latestTs !== a.latestTs) return b.latestTs - a.latestTs
    return a.name.localeCompare(b.name)
  })

  const workspaceSystems: AtlasStarSystem[] = workspaceDescriptors.map(
    ({ latestTs: _latestTs, ...desc }) => ({
      ...desc,
      pos: placedWorkspaces.positions.get(desc.id) ?? [0, 0, 0],
    }),
  )
  const workspaceMap = new Map<string, AtlasStarSystem>(workspaceSystems.map(s => [s.id, s]))

  // Keep one stable Black Hole position across both lenses (max radial extent of either lens)
  const bhPos: AtlasVec3 =
    Math.hypot(placedWorkspaces.blackHolePos[0], placedWorkspaces.blackHolePos[2]) >
    Math.hypot(placedPartners.blackHolePos[0], placedPartners.blackHolePos[2])
      ? placedWorkspaces.blackHolePos
      : placedPartners.blackHolePos

  const blackHoleSystem: AtlasStarSystem = {
    id: ATLAS_BLACKHOLE_ID,
    name: labels.blackHoleSystemName,
    color: rgb01ToHex(ATLAS_CHROME_RGB.warmGold),
    pos: bhPos,
    isBlackHole: true,
    desc: labels.blackHoleSystemDesc,
  }

  return {
    partnerSystems,
    workspaceSystems,
    blackHoleSystem,
    activeSessions,
    archivedSessions,
    partnerMap,
    workspaceMap,
  }
}

export function getActiveStarSystems(
  universe: AtlasUniverseModel,
  lens: AtlasLens,
): readonly AtlasStarSystem[] {
  const base = lens === 'partner' ? universe.partnerSystems : universe.workspaceSystems
  return [...base, universe.blackHoleSystem]
}

export function getStarSystemById(
  universe: AtlasUniverseModel,
  lens: AtlasLens,
  id: string | null | undefined,
): AtlasStarSystem | null {
  if (!id) return null
  if (id === ATLAS_BLACKHOLE_ID) return universe.blackHoleSystem
  const map = lens === 'partner' ? universe.partnerMap : universe.workspaceMap
  return map.get(id) ?? null
}

export function getSessionSystemId(
  universe: AtlasUniverseModel,
  lens: AtlasLens,
  session: AtlasSessionNode,
): string {
  if (session.archived) return ATLAS_BLACKHOLE_ID
  if (lens === 'partner') {
    return universe.partnerMap.has(session.partnerId)
      ? session.partnerId
      : (universe.partnerSystems[0]?.id ?? session.partnerId)
  }
  return universe.workspaceMap.has(session.workspaceId)
    ? session.workspaceId
    : (universe.workspaceMap.has(ATLAS_UNASSIGNED_WORKSPACE_ID)
        ? ATLAS_UNASSIGNED_WORKSPACE_ID
        : (universe.workspaceSystems[0]?.id ?? session.workspaceId))
}

export function matchesAtlasSearch(
  session: AtlasSessionNode,
  rawQuery: string,
  partnerMap?: ReadonlyMap<string, Pick<AtlasStarSystem, 'name'>>,
): boolean {
  const q = rawQuery.trim()
  if (!q) return true
  const moonNames = session.moons.map(m => m.name).join(' ')
  const participantIds = session.participants ?? []
  const cachedPartNames =
    (session as AtlasSessionNodeWithSearchNames)[ATLAS_PARTICIPANT_NAMES_SYM] ?? []
  const resolvedPartNames =
    partnerMap && participantIds.length > 0
      ? participantIds.map(id => partnerMap.get(id)?.name ?? '').filter(Boolean)
      : []
  const hay = [
    session.title,
    session.workspaceName,
    session.partnerName,
    session.preview,
    moonNames,
    ...participantIds,
    ...cachedPartNames,
    ...resolvedPartNames,
    session.id,
  ].join(' ')
  return scoreFuzzyMatch(q, hay) >= 0
}
