import type { ArtifactEntry, ArtifactKind } from '../artifacts/types.js'
import type { CharacterPresenceState } from '../navigation/session-model.js'

export type AtlasLens = 'partner' | 'workspace'
export type AtlasTier = 'galaxy' | 'system' | 'planet'
export type AtlasStarStyle = 'volumetric' | 'classic'
export type AtlasVec3 = readonly [number, number, number]
export type AtlasMutableVec3 = [number, number, number]
export type AtlasRgb01 = readonly [number, number, number]

export type AtlasMoonKind = 'artifact' | 'image' | 'video' | 'code' | 'cluster'

export interface AtlasOrbitBasis {
  readonly u: AtlasVec3
  readonly v: AtlasVec3
  readonly n?: AtlasVec3
}

export interface AtlasOrbitDef {
  readonly id: string
  readonly radius: number
  readonly inc: number
  readonly node: number
  readonly speed: number
}

export interface AtlasStarSystem {
  readonly id: string
  readonly name: string
  readonly color: string
  readonly pos: AtlasVec3
  readonly desc: string
  readonly isBlackHole?: boolean
  readonly isLounge?: boolean
  readonly isUnassignedWorkspace?: boolean
  readonly presence?: CharacterPresenceState
  readonly avatar?: string
}

export interface AtlasMoonItem {
  readonly id: string
  readonly sessionId: string
  readonly type: AtlasMoonKind
  readonly name: string
  readonly detail: string
  readonly isCluster?: boolean
  readonly items?: readonly AtlasMoonItem[]
  readonly snippet?: string
  readonly filePath?: string
  readonly addedLines?: number
  readonly deletedLines?: number
  readonly fileStatus?: 'modified' | 'added' | 'deleted'
  readonly binary?: boolean
  readonly oversized?: boolean
  readonly thumbnailUrl?: string
  readonly mimeType?: string
  readonly artifactKind?: ArtifactKind
  readonly artifactLang?: string
  readonly artifactEntry?: ArtifactEntry
}

export interface AtlasOrbitMoon extends AtlasMoonItem {
  readonly radius: number
  readonly angle0: number
  readonly speed: number
  readonly basis: AtlasOrbitBasis
}

export interface AtlasSessionNode {
  readonly id: string
  readonly title: string
  readonly partnerId: string
  readonly partnerName: string
  readonly partnerColor: string
  readonly workspaceId: string
  readonly workspaceName: string
  readonly cwd: string | null
  readonly updatedAt: number
  readonly updatedMinutes: number
  readonly pinned: boolean
  readonly streaming: boolean
  readonly archived: boolean
  readonly blank: boolean
  readonly isFork: boolean
  readonly isGroup: boolean
  readonly isTrigger: boolean
  readonly hasUnreadTrigger: boolean
  readonly preview: string
  readonly participants?: readonly string[]
  readonly moons: readonly AtlasMoonItem[]
}

export interface AtlasUniverseModel {
  readonly partnerSystems: readonly AtlasStarSystem[]
  readonly workspaceSystems: readonly AtlasStarSystem[]
  readonly blackHoleSystem: AtlasStarSystem
  readonly activeSessions: readonly AtlasSessionNode[]
  readonly archivedSessions: readonly AtlasSessionNode[]
  readonly partnerMap: ReadonlyMap<string, AtlasStarSystem>
  readonly workspaceMap: ReadonlyMap<string, AtlasStarSystem>
}

export interface AtlasBodyOrbitState {
  x: number
  y: number
  z: number
  readonly sysId: string
  readonly ringType: 'orbit' | 'kuiper' | 'archive'
  readonly orbitIdx: number
  readonly radius: number
  readonly angle0: number
  readonly speed: number
  readonly basis: AtlasOrbitBasis | null
  readonly kuiperY: number
  readonly kuiperAgeNorm: number
  readonly size: number
  moons: readonly AtlasOrbitMoon[]
}

export interface AtlasCameraState {
  target: AtlasMutableVec3
  yaw: number
  pitch: number
  dist: number
}

export interface AtlasCameraBasis {
  camPos: AtlasVec3
  camRight: AtlasVec3
  camUp: AtlasVec3
  camFwd: AtlasVec3
}

export interface AtlasProjectedPoint {
  readonly visible: boolean
  readonly onScreen: boolean
  readonly x: number
  readonly y: number
  readonly ndcX: number
  readonly ndcY: number
  readonly vz: number
  readonly pxPerUnit: number
}

export type AtlasHitTarget =
  | {
      readonly kind: 'blackhole'
      readonly id: 'blackhole'
      readonly x: number
      readonly y: number
      readonly r: number
      readonly vz: number
      readonly data: AtlasStarSystem
      readonly isDistant: boolean
      readonly count: number
    }
  | {
      readonly kind: 'system'
      readonly id: string
      readonly x: number
      readonly y: number
      readonly r: number
      readonly vz: number
      readonly data: AtlasStarSystem
      readonly count: number
      readonly matchCount: number
      readonly distCam: number
      readonly isDistant: boolean
    }
  | {
      readonly kind: 'planet'
      readonly id: string
      readonly x: number
      readonly y: number
      readonly r: number
      readonly vz: number
      readonly data: AtlasSessionNode
      readonly isKuiper: boolean
      readonly isArchived: boolean
    }
  | {
      readonly kind: 'moon'
      readonly id: string
      readonly x: number
      readonly y: number
      readonly r: number
      readonly vz: number
      readonly data: AtlasOrbitMoon
      readonly parentSession: AtlasSessionNode
    }

export type AtlasDragKind = 'planet' | 'workspace-star' | 'partner-star' | 'lounge-star'

export function isStarDragKind(kind: AtlasDragKind | undefined | null): boolean {
  return kind === 'workspace-star' || kind === 'partner-star' || kind === 'lounge-star'
}

export interface AtlasDraggingPlanetState {
  readonly id: string
  readonly isArchived: boolean
  /** Distinguishes session planet drags from star system drags (`'planet'` by default). */
  readonly dragKind?: AtlasDragKind
  /** True when the dragged star supports outer-halo session archiving but cannot be deleted at the singularity (e.g. default partner or Lounge). */
  readonly protectedFromDelete?: boolean
  /** True when pulling directly toward the visible 3D central Black Hole rather than the corner edge portal. */
  useCentralBh?: boolean
  screenX: number
  screenY: number
  /** Initial pointer-to-planet-center offset eased smoothly to zero during drag. */
  offsetX?: number
  offsetY?: number
  pullState: 'none' | 'horizon' | 'singularity' | 'escape'
}

export interface AtlasPlanetSnapBackState {
  readonly id: string
  readonly isArchived: boolean
  readonly dragKind?: AtlasDragKind
  readonly mode: 'return' | 'capture' | 'escape'
  /** Current animated screen position in CSS pixels. */
  x: number
  y: number
  /** Screen-space velocity (CSS px / s) for damped spring return or radial escape launch. */
  vx: number
  vy: number
  /** Target sink coordinates (CSS px) for `capture` or Black Hole center for `escape`. */
  sinkX: number
  sinkY: number
  /** Elapsed time in seconds since release. */
  elapsed: number
}

export interface AtlasWindowSize {
  readonly w: number
  readonly h: number
}

export interface AtlasWindowGeometry {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly z: number
}

export interface AtlasFloatingWindowState extends AtlasWindowGeometry {
  /** Stable multi-tab floating container identifier (falls back to `sessionId` for v1 compat literals). */
  readonly id?: string
  /** Currently active tab session ID (always mirrors `activeSessionId` for backwards compatibility). */
  readonly sessionId: string
  /** Ordered non-empty list of session IDs hosted as tabs in this floating window. */
  readonly tabs?: readonly string[]
  /** Currently active tab session ID inside `tabs` (mirrors `sessionId`). */
  readonly activeSessionId?: string
  readonly minimized: boolean
  readonly animateLayout?: boolean
  readonly justSpawned?: boolean
}

export type AtlasTileSnapshot = Readonly<Record<string, AtlasWindowGeometry>>

export interface AtlasWindowsLayoutState {
  readonly windows: readonly AtlasFloatingWindowState[]
  readonly focusedWindowId?: string | null
  readonly focusedSessionId: string | null
  readonly zCounter: number
  readonly isTiled: boolean
  readonly preTileSnapshot: AtlasTileSnapshot | null
  /** User's last manually resized floating-window dimensions (persisted across closes & restarts). */
  readonly preferredWindowSize?: AtlasWindowSize | null
}

export interface AtlasTabDragPreview {
  readonly sourceWindowId: string
  readonly sessionId: string
  readonly title: string
  readonly partnerColor: string
  readonly tabCount?: number
  readonly clientX: number
  readonly clientY: number
  readonly mode: 'reorder' | 'detach' | 'merge'
  readonly targetWindowId: string | null
  readonly insertIndex: number | null
}

export interface AtlasLiveToolCallSummary {
  readonly id: string
  readonly name: string
  readonly status: 'running' | 'done' | 'error'
}

export interface AtlasLiveMessageItem {
  readonly id: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly reasoning?: string
  readonly senderName?: string
  readonly senderColor?: string
  readonly streaming?: boolean
  readonly interrupted?: boolean
  readonly time?: number
  readonly seq?: number
  readonly tools?: readonly AtlasLiveToolCallSummary[]
}

export interface AtlasModelOption {
  readonly provider: string
  readonly providerName: string
  readonly model: string
  readonly label: string
}

export interface AtlasModelSelectionInfo {
  readonly current: {
    readonly provider: string
    readonly model: string
    readonly label: string
    readonly reasoningEffort?: string
  } | null
  readonly options: readonly AtlasModelOption[]
  readonly status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  readonly canSwitch: boolean
}

export interface AtlasContextUsageInfo {
  readonly percent: number
  readonly usedTokens: number
  readonly contextWindow: number
  readonly systemTokens?: number
  readonly toolsTokens?: number
  readonly messageTokens?: number
}

export interface AtlasPendingAttachment {
  readonly id: string
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mimeType: string
  readonly sizeBytes: number
  readonly file?: File
  readonly previewUrl?: string
  readonly dataUrl?: string
  readonly dataBase64?: string
  readonly receiptId?: string
  readonly status: 'uploading' | 'ready' | 'error'
  readonly error?: string
}

export interface AtlasSessionLiveSnapshot {
  readonly sessionId: string
  readonly loading: boolean
  readonly loadingOlder: boolean
  readonly hasMore: boolean
  readonly running: boolean
  readonly messages: readonly AtlasLiveMessageItem[]
  readonly moons: readonly AtlasMoonItem[]
  readonly error: string | null
  readonly canSend: boolean
  readonly modelInfo: AtlasModelSelectionInfo
  readonly contextUsage: AtlasContextUsageInfo | null
  readonly memoryMode: 'write' | 'readonly' | 'incognito' | null
}

export type AtlasInspectorState =
  | null
  | {
      readonly kind: 'moon'
      readonly sessionId: string
      readonly moon: AtlasMoonItem
      readonly fromCluster?: AtlasMoonItem
    }
  | {
      readonly kind: 'cluster'
      readonly sessionId: string
      readonly moon: AtlasMoonItem
    }
  | {
      readonly kind: 'archive'
      readonly sessionId: string
    }

export interface AtlasSkyPalette {
  readonly bgTop: AtlasRgb01
  readonly bgBot: AtlasRgb01
  readonly nebA: AtlasRgb01
  readonly nebB: AtlasRgb01
  readonly nebWarm: AtlasRgb01
}

export interface AtlasNavigationCommand {
  readonly seq: number
  readonly kind: 'fly-galaxy' | 'fly-system' | 'fly-planet' | 'hover-session' | 'fly-blackhole'
  readonly targetId?: string | null
  readonly openWindow?: boolean
  readonly skipSpawnAnim?: boolean
}
