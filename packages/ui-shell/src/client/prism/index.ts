export {
  AnchoredPrismPopover,
  clampNumber,
  formatCompactTokens,
  resolveAnchoredTheme,
  type AnchoredPrismPopoverProps,
} from './prism-popover.js'

export {
  ApsisContextVial,
  buildContextSpliceSegments,
  computeContextOccupancy,
  createApsisContextVialSlot,
  resolveContextVialLevel,
  type ApsisContextVialProps,
  type ContextBreakdownProjectionLike,
  type ContextPressureProjectionLike,
  type ContextSpliceKey,
  type ContextSpliceSegment,
  type ContextVialLevel,
  type ContextVialOccupancy,
  type ContextVialSlotFactoryDeps,
  type ContextVialSlotRuntimeProps,
} from './ApsisContextVial.js'

export {
  buildModelEffortStorageKey,
  fuzzyMatchModelQuery,
  HYSTERESIS_BACKWARD_THRESHOLD,
  HYSTERESIS_FORWARD_THRESHOLD,
  MODEL_EFFORT_STORAGE_KEY,
  ratioForHysteresisIndex,
  ratioFromPointerX,
  readRememberedModelEffort,
  resolveEffectiveModelEffort,
  stepHysteresisIndex,
  writeRememberedModelEffort,
  type FuzzyModelMatchResult,
  type HysteresisStepOptions,
  type MinimalModelEffortStorage,
  type ResolveEffectiveModelEffortInput,
} from './hysteresis-slider.js'

export {
  ApsisModelEffortPicker,
  createApsisModelEffortSlot,
  resolveEffortDisplayLabel,
  type ApsisModelEffortPickerProps,
  type ModelEffortSlotFactoryDeps,
  type ModelEffortSlotRuntimeProps,
  type PrismModelCatalogEntryLike,
  type PrismModelDirectoryLike,
  type PrismModelDirectoryStateLike,
  type PrismModelProviderGroupLike,
  type PrismModelReasoningEffortLike,
  type PrismModelReasoningLike,
  type PrismModelSelectionLike,
} from './ApsisModelEffortPicker.js'

export {
  ApsisPermissionShield,
  createApsisPermissionShieldSlot,
  DEFAULT_PERMISSION_PRESETS,
  isHighTrustPermissionPreset,
  isWorkspaceWriteCautionPreset,
  PERMISSION_PROJECTION_CONFIRM_TIMEOUT_MS,
  resolvePermissionPresetDescription,
  resolvePermissionPresetLabel,
  type ApsisPermissionShieldProps,
  type PermissionCatalogSnapshotLike,
  type PermissionPresetOptionLike,
  type PermissionShieldSlotFactoryDeps,
  type PermissionShieldSlotRuntimeProps,
  type PermissionsProjectionLike,
} from './ApsisPermissionShield.js'

export {
  ApsisRegenerateAction,
  clearAllTurnVersionPreviews,
  clearSupersededTurnDomAttributes,
  clearTurnVersionPreviewForSession,
  createApsisRegenerateActionSlot,
  getActiveTurnVersionPreview,
  hasToolStepsInLastTurn,
  isMessageInLastTurn,
  isRegenerateToolTurnForbiddenError,
  normalizeTurnVersionsPayload,
  REGENERATE_TOOL_TURN_FORBIDDEN_CODE,
  resolveSupersededTurnNumbers,
  setActiveTurnVersionPreview,
  subscribeActiveTurnVersionPreview,
  SUPERSEDED_TURN_DOM_ATTR,
  syncSupersededTurnDomAttributes,
  TURN_VERSIONS_PROJECTION_KEY,
  VERSION_COPY_HIDDEN_DOM_ATTR,
  VERSION_LIVE_HIDDEN_DOM_ATTR,
  type ActiveTurnVersionPreview,
  type ApsisRegenerateActionProps,
  type ApsisTurnVersionEntryExtended,
  type NormalizedTurnVersionsPayload,
  type RegenerateActionSlotFactoryDeps,
  type RegenerateActionSlotRuntimeProps,
  type RegenerateChatBlockLike,
  type RegenerateChatNodeLike,
  type RegenerateChatSnapshotLike,
  type TurnVersionsProjectionLike,
} from './ApsisRegenerateAction.js'

export {
  createInkFadeController,
  INK_FADE_HIGHLIGHT_NAMES,
  type HighlightRegistryLike,
  type HighlightSetLike,
  type InkFadeController,
  type InkFadeControllerOptions,
  type InkFadeHighlightName,
} from './ink-fade.js'

export {
  attachLongCodeFoldManager,
  computeFoldScrollTopCompensation,
  countCodeBlockLines,
  findCodeFoldScrollContainer,
  isCodeBlockStreaming,
  isSingleChatCodeBlock,
  LONG_CODE_FOLD_MIN_LINES,
  type LongCodeFoldController,
  type LongCodeFoldManagerOptions,
  type ScrollCompensationInput,
} from './long-code-fold.js'

export {
  ApsisEdgeOutline,
  MIN_EDGE_OUTLINE_TURNS,
  shouldHandleEdgeOutlineShortcut,
  SONAR_PULSE_DURATION_MS,
  triggerTurnSonarPulse,
  type ApsisEdgeOutlineProps,
  type EdgeOutlineTurnItem,
} from './ApsisEdgeOutline.js'

export {
  AMBIENT_AURA_DONE_FADE_MS,
  ApsisAmbientAura,
  type AmbientAuraState,
  type ApsisAmbientAuraProps,
} from './ApsisAmbientAura.js'

export {
  BATCH2_PRISM_SLOT_NAMES,
  createHostPermissionCatalogController,
  registerBatch2PrismSlots,
  runHostSessionCommand,
  type Batch2PrismSlotContextLike,
  type HostPermissionCatalogController,
  type PrismConnectionHandleLike,
  type PrismModelDirectoriesServiceLike,
  type PrismPermissionCatalogRemoteLike,
  type PrismRemoteServiceLike,
  type PrismSessionCommandOutcomeLike,
  type PrismSessionFaceLike,
  type PrismSessionsServiceLike,
  type RegisterBatch2PrismSlotsDeps,
} from './register-prism-slots.js'
