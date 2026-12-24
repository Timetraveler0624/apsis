import type { ApsisLastError, ModelRouteConfig } from '@apsis-ai/core-infra'

/** Default session mode an Agent opens in when a new conversation is started for it. */
export type AgentDefaultMode = 'chat' | 'task'

/** High-level session capability mode classification surfaced to Phase 4 UI. */
export type SessionModeKind = 'chat' | 'task' | 'creator' | 'custom' | 'legacy'

/** Dual-track persona source: internal managed `SOUL.md` or linked external `.md` file. */
export type PersonaSourceConfig =
  | {
      readonly kind: 'managed'
      readonly relPath: string
    }
  | {
      readonly kind: 'external'
      readonly filePath: string
    }

/** Fine-grained per-Agent skill visibility filter for shared `~/.agents/skills` & `$DSH_HOME/skills`. */
export interface SkillFilterConfig {
  /**
   * Skills explicitly permitted inside `apsis-chat` (Chat Mode).
   * Empty or omitted means pure conversation with zero `<available_skills>` engineering catalog.
   */
  readonly chatAllowedSkills?: readonly string[]
  /** Skills hidden across all modes for this Agent. */
  readonly blockedSkills?: readonly string[]
}

/** Allowed local avatar upload MIME types (strictly raster; SVG/HTML/GIF rejected). */
export type AllowedAvatarMimeType = 'image/png' | 'image/jpeg' | 'image/webp'

/** Input payload for `POST /api/apsis/agents/avatars`. */
export interface UploadAgentAvatarInput {
  readonly agentId: string
  readonly mimeType: AllowedAvatarMimeType
  readonly dataBase64: string
}

/** Result returned by `POST /api/apsis/agents/avatars` and `uploadAvatar()`. */
export interface UploadAgentAvatarResult {
  readonly avatar: string
  readonly profile: AgentProfileRecord
}

/** Durable User Persona entry stored in `$DSH_HOME/agents/user-personas.json`. */
export interface UserPersonaRecord {
  /** Immutable safe slug (`[a-z0-9][a-z0-9_-]{0,47}`). */
  readonly personaId: string
  readonly displayName: string
  readonly bio: string
  readonly avatar?: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** Persisted `user-personas.json` envelope on disk. */
export interface PersistedUserPersonasFile {
  readonly schemaVersion: 1
  readonly activeUserPersonaId: string | null
  readonly userPersonas: readonly UserPersonaRecord[]
}

/** Input for creating a new User Persona. */
export interface CreateUserPersonaInput {
  readonly personaId?: string
  readonly displayName: string
  readonly bio?: string
  readonly avatar?: string | null
}

/** Input for mutating an existing User Persona (`personaId` is immutable). */
export interface UpdateUserPersonaInput {
  readonly displayName?: string
  readonly bio?: string
  readonly avatar?: string | null
}

/** Input payload for `POST /api/apsis/agents/user-avatars`. */
export interface UploadUserPersonaAvatarInput {
  readonly personaId: string
  readonly mimeType: AllowedAvatarMimeType
  readonly dataBase64: string
}

/** Result returned by `POST /api/apsis/agents/user-avatars` and `uploadUserAvatar()`. */
export interface UploadUserPersonaAvatarResult {
  readonly avatar: string
  readonly persona: UserPersonaRecord
}

/** Reason recorded for a managed `SOUL.md` snapshot under `$DSH_HOME/agents/<agentId>/.soul-history/`. */
export type ManagedPersonaVersionReason = 'manual_edit' | 'unlink_copy' | 'rollback_before'

/** Metadata summary for a managed `SOUL.md` snapshot version. */
export interface ManagedPersonaVersionSummary {
  readonly versionId: string
  readonly agentId: string
  readonly createdAt: number
  readonly reason: ManagedPersonaVersionReason
  readonly charCount: number
  readonly preview: string
}

/** Full managed `SOUL.md` version snapshot payload returned by `get_persona_version`. */
export interface ManagedPersonaVersionDetail {
  readonly version: ManagedPersonaVersionSummary
  readonly content: string
}

/** Result returned by `rollback_persona_version`. */
export interface RollbackManagedPersonaVersionResult {
  readonly version: ManagedPersonaVersionSummary
  readonly persona: PersonaReadResult
}

/** Result returned by `get_profile`. */
export interface GetAgentProfileResult {
  readonly profile: AgentProfileSummary
  readonly personaContent?: string
}

/** Durable Agent Profile entry stored in `$DSH_HOME/agents/profiles.json`. */
export interface AgentProfileRecord {
  /** Immutable kebab/snake safe slug (`1:1` with `@apsis-ai/memory` partition directory). */
  readonly agentId: string
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor: string
  readonly bio: string
  /** Optional single-line home screen greeting line (max 160 chars). */
  readonly homeGreeting?: string
  readonly personaSource: PersonaSourceConfig
  readonly primaryModel?: ModelRouteConfig
  /** Optional initial `cwd` suggestion for new sessions; never restricts read access outside it. */
  readonly defaultWorkspace?: string
  readonly defaultMode: AgentDefaultMode
  readonly skillFilter?: SkillFilterConfig
  readonly createdAt: string
  readonly updatedAt: string
}

/** Non-blocking runtime status of an Agent's persona source. */
export interface PersonaStatusView {
  readonly state: 'ready' | 'empty' | 'cached_fallback' | 'missing_empty'
  readonly targetFilePath: string
  readonly charCount: number
  readonly warning?: string
  readonly lastSyncedAt?: string
  /** SHA-256 of the normalized managed SOUL.md content on disk (used for same-source conflict detection). */
  readonly contentSha256?: string
}

/** Read result returned by `readPersonaPrompt(agentId)`. */
export interface PersonaReadResult {
  readonly agentId: string
  readonly content: string
  readonly source: PersonaSourceConfig
  readonly status: PersonaStatusView
}

/** Wire-safe Agent Profile summary projected onto `/api/apsis/stream` (`topic: 'agents'`). */
export interface AgentProfileSummary extends AgentProfileRecord {
  readonly personaStatus: PersonaStatusView
}

/** Persisted `profiles.json` envelope on disk. */
export interface PersistedAgentProfilesFile {
  readonly schemaVersion: 1
  readonly activeAgentId: string
  readonly profiles: readonly AgentProfileRecord[]
}

/** Input for creating a new Agent Profile. */
export interface CreateAgentProfileInput {
  /** Optional safe slug; when omitted or blank, auto-generated from `displayName`. */
  readonly agentId?: string
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor?: string
  readonly bio?: string
  readonly homeGreeting?: string | null
  readonly personaSource?: PersonaSourceConfig
  readonly initialPersonaContent?: string
  readonly primaryModel?: ModelRouteConfig | null
  readonly defaultWorkspace?: string | null
  readonly defaultMode?: AgentDefaultMode
  readonly skillFilter?: SkillFilterConfig
}

/** Input for mutating an existing Agent Profile (`agentId` is immutable!). */
export interface UpdateAgentProfileInput {
  readonly displayName?: string
  readonly avatar?: string | null
  readonly accentColor?: string
  readonly bio?: string
  readonly homeGreeting?: string | null
  readonly personaSource?: PersonaSourceConfig
  readonly primaryModel?: ModelRouteConfig | null
  readonly defaultWorkspace?: string | null
  readonly defaultMode?: AgentDefaultMode
  readonly skillFilter?: SkillFilterConfig | null
}

/** Registered preset entry projected for UI mode pickers. */
export interface ModePresetView {
  readonly presetId: string
  readonly modeKind: SessionModeKind
  readonly name?: string
  readonly description?: string
  readonly isDefault: boolean
  readonly broken?: string
}

/** Durable provenance payload written to `plugin:apsis-agent-profile/task-handoff`. */
export interface TaskHandoffRecord {
  readonly fromSessionId: string
  readonly agentId: string
  readonly summary: string
  readonly note?: string
  readonly createdAt: string
}

/** Live foreground session state projected onto SSE `agents` topic. */
export interface SessionAgentModeView {
  readonly sessionId: string
  readonly agentId: string
  readonly presetId: string | null
  readonly modeKind: SessionModeKind
  readonly locked: boolean
  readonly planModeActive: boolean
  readonly planModePending: boolean
  readonly handoffFromSessionId?: string
  readonly handoffSummary?: string
  readonly handoffNote?: string
  readonly handoffCreatedAt?: string
}

/** Durable superseded assistant reply snapshot stored in `plugin:apsis-agent-profile/turn-versions`. */
export interface TurnVersionRecord {
  readonly version: number
  readonly replacedAt: string
  readonly startSeq: number
  readonly endSeq: number
  readonly assistantText: string
  /** Primary DSH turn number of the superseded assistant reply. */
  readonly turn?: number
  /** All DSH turn numbers shadowed by this replacement, when multiple. */
  readonly supersededTurns?: readonly number[]
  /** True when this replacement was triggered by in-place user prompt editing (`UX-3`). */
  readonly editedPrompt?: boolean
  /** Updated user prompt text persisted with an in-place prompt edit. */
  readonly promptText?: string
  /** User prompt text that actually produced this archived reply version (for synchronized version browsing). */
  readonly previousPromptText?: string
  /** Original append `user/message` seq of the edited prompt chain. */
  readonly rootUserSeq?: number
  /** Original append `user/message` ID of the edited prompt chain. */
  readonly rootUserMessageId?: string
  /** Turn number reactivated in place when switching back to a historical version. */
  readonly activatedTurn?: number
  /** Version number reactivated in place (excluded from archived `versions` while it is the active live version). */
  readonly activatedVersion?: number
}

/** Active prompt-edit overlay keyed back to the original append user message rendered by DSH ChatView. */
export interface EditedPromptEntry {
  readonly rootSeq: number
  readonly rootMessageId?: string
  readonly currentSeq: number
  readonly text: string
  readonly editedAt?: string
}

/** Wire-safe projection & `list_turn_versions` payload for trailing turn regeneration & prompt-edit UI. */
export interface TurnVersionsProjectionValue {
  readonly versions: readonly TurnVersionRecord[]
  readonly supersededTurns: readonly number[]
  readonly lastTurnHasTools: boolean
  readonly editedPrompts?: readonly EditedPromptEntry[]
}

export type TurnVersionsListResult = TurnVersionsProjectionValue

/** Input for editing a user prompt (Choice A: Path-A in-place replace on clean last turn; auto-fork otherwise). */
export interface EditUserPromptInput {
  readonly text: string
  readonly targetSeq?: number
  readonly targetMessageId?: string
  readonly expectedCurrentSeq?: number
  readonly forceFork?: boolean
}

/** Result returned by `editUserPrompt`. */
export interface EditUserPromptResult {
  readonly mode: 'replace' | 'fork'
  readonly sessionId: string
  readonly targetSessionId: string
  readonly startSeq?: number
  readonly endSeq?: number
  readonly forkedFromSeq?: number | null
  readonly editedPrompt?: EditedPromptEntry
  readonly supersededTurns?: readonly number[]
  readonly lastTurnHasTools?: boolean
  readonly previousVersions?: readonly TurnVersionRecord[]
}

/** Input for activating a historical version of the trailing turn so subsequent messages continue from it. */
export interface ActivateTurnVersionInput {
  readonly targetVersion: number
}

/** Result returned by `activateTurnVersion`. */
export interface ActivateTurnVersionResult {
  readonly sessionId: string
  readonly activatedVersion: number
  readonly activatedTurn?: number
  readonly startSeq: number
  readonly endSeq: number
  readonly supersededTurns: readonly number[]
  readonly lastTurnHasTools: boolean
  readonly previousVersions: readonly TurnVersionRecord[]
  readonly editedPrompts?: readonly EditedPromptEntry[]
}

/** Result returned by `regenerateLastTurn`. */
export interface RegenerateLastTurnResult {
  readonly sessionId: string
  readonly startSeq: number
  readonly endSeq: number
  readonly versionIndex: number
  readonly totalVersions: number
  readonly supersededRange: {
    readonly startSeq: number
    readonly endSeq: number
  }
  readonly supersededTurns: readonly number[]
  readonly lastTurnHasTools: boolean
  readonly previousVersions: readonly TurnVersionRecord[]
}

/** Result returned by `handoffToTaskSession`. */
export interface TaskHandoffResult {
  readonly fromSessionId: string
  readonly taskSessionId: string
  readonly agentId: string
  readonly presetId: string
  readonly cwd: string
  readonly summary: string
  readonly note?: string
  readonly createdAt: string
}

/** Snapshot metadata for a backed-up custom bundle under `$DSH_HOME/profiles/apsis/.custom-bundle-backups/`. */
export interface CustomBundleBackupSummary {
  readonly backupId: string
  readonly bundleId: string
  readonly bundleDir: string
  readonly existedBefore: boolean
  readonly createdAt: string
  readonly note?: string
}

/** Archived partner profile snapshot stored under `$DSH_HOME/agents/<agentId>/.archived-profile.json` when retaining memory. */
export interface ArchivedAgentProfileSnapshot {
  readonly schemaVersion: 1
  readonly agentId: string
  readonly displayName: string
  readonly avatar?: string
  readonly accentColor: string
  readonly bio: string
  readonly homeGreeting?: string
  readonly personaSource: PersonaSourceConfig
  readonly primaryModel?: ModelRouteConfig
  readonly defaultWorkspace?: string
  readonly defaultMode: AgentDefaultMode
  readonly skillFilter?: SkillFilterConfig
  readonly createdAt: string
  readonly archivedAt: string
}

/** Read-only summary of an idle/orphan partner memory partition on disk without an active profile. */
export interface OrphanAgentMemorySummary {
  readonly agentId: string
  readonly displayName: string
  readonly accentColor?: string
  readonly bio?: string
  readonly hasArchivedProfile: boolean
  readonly hasManagedSoul: boolean
  readonly archivedAt: string | null
  readonly hasMemoryDir: boolean
  readonly hasSqliteIndex: boolean
  /**
   * Whether this idle entry can be restored back into an active partner profile (`P2-02`).
   * `false` when only an orphaned SQLite index remains (no snapshot, SOUL, or plain-text memory)
   * or when the disk directory slug exceeds agent-profile's 48-char slug limit.
   */
  readonly restorable: boolean
  readonly activeItemCount: number
  readonly invalidatedItemCount: number
  readonly journalCount: number
  readonly fileCount: number
  readonly totalBytes: number
  readonly lastUpdatedAt: number | null
}

/** Options controlling whether deleting a partner also permanently purges its private memory & local SQLite index. */
export interface DeleteAgentProfileOptions {
  /**
   * - `true`: permanently deletes `$DSH_HOME/memory/agents/<id>/`, `$DSH_HOME/cache/memory-index/<id>/`, and `$DSH_HOME/agents/<id>/`.
   * - `false` (or omitted for legacy callers): preserves private memory & `SOUL.md` and saves `.archived-profile.json` so it can be restored or purged later from "Idle Memories".
   */
  readonly purgeMemory?: boolean
  /** Optional optimistic-concurrency profile `updatedAt` token captured during preflight (`P1-05`). */
  readonly expectedUpdatedAt?: string
}

/** Read-only pre-flight result confirming a partner can safely be deleted before any 1v1 sessions are touched (`P1-03`). */
export interface PreflightDeleteAgentProfileResult {
  readonly agentId: string
  readonly expectedUpdatedAt: string
  readonly purgeMemory: boolean
}

/** Result returned by `deleteProfile` / `delete_profile`. */
export interface DeleteAgentProfileResult {
  readonly deletedAgentId: string
  readonly activeAgentId: string
  readonly memoryPurged: boolean
  readonly agentDirRemoved: boolean
  readonly memoryPurgeError?: string
  readonly agentDirPurgeError?: string
}

/** Result returned by `restoreOrphanAgent` / `restore_orphan_agent`. */
export interface RestoreOrphanAgentResult {
  readonly profile: AgentProfileRecord
  readonly restoredFromSnapshot: boolean
  readonly preservedSoul: boolean
}

/** Result returned by `purgeOrphanAgent` / `purge_orphan_agent`. */
export interface PurgeOrphanAgentResult {
  readonly agentId: string
  readonly memoryDirRemoved: boolean
  readonly sqliteIndexRemoved: boolean
  readonly agentDirRemoved: boolean
}

/** Result returned by `reorderProfiles` / `reorder_profiles`. */
export interface ReorderAgentProfilesResult {
  readonly agentIds: readonly string[]
  readonly profiles: readonly AgentProfileSummary[]
}

/** Complete `/api/apsis/stream` (`topic: 'agents'`) & `/api/apsis/agents/snapshot` state slice. */
export interface ApsisAgentProfileSnapshot {
  readonly revision: number
  readonly defaultAgentId: string
  readonly activeAgentId: string
  readonly profiles: readonly AgentProfileSummary[]
  /** Idle / orphan partner memory partitions on disk that have no active profile (hidden in UI when empty). */
  readonly orphanAgents?: readonly OrphanAgentMemorySummary[]
  readonly activeUserPersonaId: string | null
  readonly userPersonas: readonly UserPersonaRecord[]
  readonly availablePresets: readonly ModePresetView[]
  readonly sessions: Readonly<Record<string, SessionAgentModeView>>
  readonly customBundleBackups: readonly CustomBundleBackupSummary[]
  readonly lastError: ApsisLastError | null
}

/** Discriminated action union accepted by `POST /api/apsis/agents/actions`. */
export type AgentProfileClientActionRequest =
  | { readonly action: 'list_profiles' }
  | {
      readonly action: 'get_profile'
      readonly agentId: string
      readonly includePersonaContent?: boolean
    }
  | {
      readonly action: 'create_profile'
      readonly input: CreateAgentProfileInput
    }
  | {
      readonly action: 'update_profile'
      readonly agentId: string
      readonly patch: UpdateAgentProfileInput
    }
  | {
      readonly action: 'preflight_delete_profile'
      readonly agentId: string
      readonly purgeMemory?: boolean
    }
  | {
      readonly action: 'delete_profile'
      readonly agentId: string
      readonly purgeMemory?: boolean
      readonly expectedUpdatedAt?: string
    }
  | { readonly action: 'list_orphan_agents' }
  | {
      readonly action: 'restore_orphan_agent'
      readonly agentId: string
    }
  | {
      readonly action: 'purge_orphan_agent'
      readonly agentId: string
    }
  | {
      readonly action: 'set_active_agent'
      readonly agentId: string
    }
  | {
      readonly action: 'reorder_profiles'
      readonly agentIds: readonly string[]
      readonly expectedOrder?: readonly string[]
    }
  | {
      readonly action: 'write_managed_persona'
      readonly agentId: string
      readonly content: string
      readonly expectedBaseSha256?: string
    }
  | {
      readonly action: 'link_external_persona'
      readonly agentId: string
      readonly filePath: string
    }
  | {
      readonly action: 'unlink_external_persona'
      readonly agentId: string
      readonly copyCachedToManaged?: boolean
    }
  | {
      readonly action: 'refresh_external_persona'
      readonly agentId: string
    }
  | {
      readonly action: 'list_persona_versions'
      readonly agentId: string
    }
  | {
      readonly action: 'get_persona_version'
      readonly agentId: string
      readonly versionId: string
    }
  | {
      readonly action: 'rollback_persona_version'
      readonly agentId: string
      readonly versionId: string
    }
  | {
      readonly action: 'bind_session'
      readonly sessionId: string
      readonly agentId: string
      readonly preservePreset?: boolean
    }
  | {
      readonly action: 'select_session_mode'
      readonly sessionId: string
      readonly mode: string
    }
  | {
      readonly action: 'handoff_to_task'
      readonly fromSessionId: string
      readonly summary?: string
      readonly note?: string
      readonly cwd?: string
    }
  | {
      readonly action: 'backup_custom_bundle'
      readonly bundleId: string
      readonly note?: string
    }
  | {
      readonly action: 'list_custom_bundle_backups'
    }
  | {
      readonly action: 'rollback_custom_bundle'
      readonly backupId: string
    }
  | {
      readonly action: 'regenerate_last_turn'
      readonly sessionId: string
    }
  | {
      readonly action: 'edit_user_prompt'
      readonly sessionId: string
      readonly text: string
      readonly targetSeq?: number
      readonly targetMessageId?: string
      readonly expectedCurrentSeq?: number
      readonly forceFork?: boolean
    }
  | {
      readonly action: 'list_turn_versions'
      readonly sessionId: string
    }
  | {
      readonly action: 'activate_turn_version'
      readonly sessionId: string
      readonly targetVersion: number
    }
  | { readonly action: 'list_user_personas' }
  | {
      readonly action: 'create_user_persona'
      readonly input: CreateUserPersonaInput
    }
  | {
      readonly action: 'update_user_persona'
      readonly personaId: string
      readonly patch: UpdateUserPersonaInput
    }
  | {
      readonly action: 'delete_user_persona'
      readonly personaId: string
    }
  | {
      readonly action: 'set_active_user_persona'
      readonly personaId: string | null
    }
