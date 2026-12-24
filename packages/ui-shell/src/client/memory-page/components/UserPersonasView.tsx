import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react'
import type { ShellTranslate } from '../../i18n.js'
import {
  SettingsBadge,
  SettingsBanner,
  SettingsButton,
  SettingsCard,
  SettingsCheckbox,
  SettingsEmptyState,
  SettingsInput,
  SettingsRow,
  SettingsSectionHeader,
  useTransientSavedNotice,
} from '../../settings/components/SettingsControls.js'
import { AvatarPickerPopover } from '../../shared/AvatarPickerPopover.js'
import { FieldHelpTip } from '../../shared/FieldHelpTip.js'
import {
  AVATAR_ACCEPT_ATTRIBUTE,
  AvatarProcessingError,
  prepareAvatarUploadPayload,
  type PreparedAvatarPayload,
} from '../avatar-utils.js'
import { getAutosaveCoordinator } from '../autosave-coordinator.js'
import {
  isValidAgentSlug,
  type ApsisMemoryPageAdapter,
  type ApsisUserPersonaRecordLike,
} from '../types.js'
import {
  AgentAvatarBadge,
  formatErrorMessage,
  MemoryConfirmModal,
  MemoryTextarea,
  useMemoryPageState,
} from './MemoryPageShared.js'
import css from './UserPersonasView.module.css'

const MAX_DISPLAY_NAME_LENGTH = 80
const MAX_BIO_LENGTH = 1000
/** Transient "Saved / Created / Deleted" pill lifetime (fades out, never sticks across views). */
export const USER_PERSONA_SAVED_NOTICE_MS = 2400

export interface UserPersonasViewProps {
  readonly adapter: ApsisMemoryPageAdapter
  readonly t: ShellTranslate
  readonly onDirtyChange?: (dirty: boolean) => void
}

/** Pending avatar change in the form. Object identity doubles as the "which draft" token. */
type AvatarDraft =
  | { readonly kind: 'upload'; readonly payload: PreparedAvatarPayload }
  | { readonly kind: 'preset'; readonly value: string }
  | { readonly kind: 'clear' }

interface PersonaTextFields {
  readonly displayName: string
  readonly bio: string
}

interface PersonaConfirmed extends PersonaTextFields {
  readonly avatar: string | undefined
}

/** One autosave unit for an existing persona; only the listed fields are compared/sent. */
interface PersonaSaveChange {
  readonly displayName?: string
  readonly bio?: string
  readonly avatar?: AvatarDraft
}

interface PersonaSaveOutcome {
  readonly next: PersonaConfirmed
  readonly changed: boolean
}

type FormMode =
  | { readonly kind: 'create' }
  | { readonly kind: 'edit'; readonly personaId: string }

/** Only warnings/errors persist as banners; success feedback uses the transient pill. */
interface NoticeState {
  readonly tone: 'warn' | 'danger'
  readonly message: string
}

function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ')
}

function confirmedFromRecord(persona: ApsisUserPersonaRecordLike): PersonaConfirmed {
  return {
    displayName: persona.displayName.trim(),
    bio: (persona.bio ?? '').trim(),
    avatar: persona.avatar,
  }
}

/** Roll back failed fields to the server-confirmed value, but only if nothing newer was queued. */
function revertFailedFields(
  current: PersonaTextFields,
  change: PersonaSaveChange,
  confirmed: PersonaTextFields,
): PersonaTextFields {
  return {
    displayName:
      change.displayName !== undefined && current.displayName === change.displayName
        ? confirmed.displayName
        : current.displayName,
    bio: change.bio !== undefined && current.bio === change.bio ? confirmed.bio : current.bio,
  }
}

function mapAvatarError(err: unknown, t: ShellTranslate): string {
  if (err instanceof AvatarProcessingError) {
    if (err.code === 'unsupported_type') {
      return t('agentProfile.field.avatarErrorType')
    }
    if (err.code === 'file_too_large' || err.code === 'output_too_large') {
      return t('agentProfile.field.avatarErrorSize')
    }
    return t('agentProfile.field.avatarErrorProcess')
  }
  return formatErrorMessage(err)
}

export function UserPersonasView({
  adapter,
  t,
  onDirtyChange,
}: UserPersonasViewProps): ReactNode {
  const state = useMemoryPageState(adapter)
  const { profilesAvailable, userPersonas, activeUserPersonaId } = state

  const [formMode, setFormModeState] = useState<FormMode | null>(null)
  const [displayName, setDisplayName] = useState('')
  const [slug, setSlug] = useState('')
  const [bio, setBio] = useState('')
  const [setDefaultOnCreate, setSetDefaultOnCreate] = useState(true)
  const [existingAvatar, setExistingAvatar] = useState<string | undefined>(undefined)
  const [avatarDraft, setAvatarDraftState] = useState<AvatarDraft | null>(null)
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarError, setAvatarError] = useState<string | null>(null)
  const [avatarDeferredWarning, setAvatarDeferredWarning] = useState<string | null>(null)
  const [nameTouched, setNameTouched] = useState(false)

  // Edit-mode autosave bookkeeping (values already handed to the save queue for this form)
  const [queuedText, setQueuedText] = useState<PersonaTextFields | null>(null)
  const [queuedAvatar, setQueuedAvatar] = useState<AvatarDraft | null>(null)
  const [pendingCounts, setPendingCounts] = useState<Readonly<Record<string, number>>>({})

  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [notice, setNotice] = useState<NoticeState | null>(null)
  const [busyPersonaId, setBusyPersonaId] = useState<string | null>(null)
  const [clearingDefault, setClearingDefault] = useState(false)

  // Delete confirmation modal
  const [deleteTarget, setDeleteTarget] = useState<ApsisUserPersonaRecordLike | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const coordinator = useMemo(() => getAutosaveCoordinator(adapter), [adapter])
  const savedNotice = useTransientSavedNotice({ durationMs: USER_PERSONA_SAVED_NOTICE_MS })

  const mountedRef = useRef(true)
  const formSessionRef = useRef(0)
  const editInputSeqRef = useRef(0)
  const avatarDecodeSeqRef = useRef(0)
  const avatarBusyRef = useRef(false)
  const avatarInputRef = useRef<HTMLInputElement | null>(null)
  const avatarAnchorRef = useRef<HTMLDivElement | null>(null)
  /** personaId currently open in the edit form (mirrors formMode for async callbacks). */
  const editingIdRef = useRef<string | null>(null)
  const editingIncarnationRef = useRef<string | null>(null)
  const avatarDraftRef = useRef<AvatarDraft | null>(null)
  /** Fields actually edited by the user in the currently open edit form (`R3-P1-09`). */
  const localTouchedFieldsRef = useRef<Set<'displayName' | 'bio'>>(new Set())
  /** Last server-confirmed fields per persona; patches are diffed against this at run time. */
  const confirmedRef = useRef(new Map<string, PersonaConfirmed>())
  /** Latest text values enqueued per persona while its queue is non-empty. */
  const enqueuedRef = useRef(new Map<string, PersonaTextFields>())

  const displayNameId = useId()
  const slugId = useId()
  const bioId = useId()
  const defaultOnCreateId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      formSessionRef.current += 1
      avatarDecodeSeqRef.current += 1
    }
  }, [])

  const setFormMode = (mode: FormMode | null): void => {
    editingIdRef.current = mode?.kind === 'edit' ? mode.personaId : null
    setFormModeState(mode)
  }

  const setAvatarDraft = (draft: AvatarDraft | null): void => {
    avatarDraftRef.current = draft
    setAvatarDraftState(draft)
  }

  const updateAvatarBusy = (busy: boolean): void => {
    avatarBusyRef.current = busy
    setAvatarBusy(busy)
  }

  const resetFormState = (): void => {
    localTouchedFieldsRef.current.clear()
    editingIncarnationRef.current = null
    setDisplayName('')
    setSlug('')
    setBio('')
    setExistingAvatar(undefined)
    setAvatarDraft(null)
    setAvatarPickerOpen(false)
    updateAvatarBusy(false)
    setAvatarError(null)
    setAvatarDeferredWarning(null)
    setNameTouched(false)
    setSubmitting(false)
    setFormError(null)
    setQueuedText(null)
    setQueuedAvatar(null)
  }

  // Prune removed or recreated (`createdAt` changed) personas from coordinator and close stale edit form (`R4-P1-07`).
  useEffect(() => {
    if (state.agentsSnapshot !== null) {
      coordinator.pruneRemovedPersonas(
        new Map(userPersonas.map(p => [p.personaId, p.createdAt ?? null])),
      )
    }
    if (formMode?.kind !== 'edit') return
    const currentRecord = userPersonas.find(p => p.personaId === formMode.personaId)
    if (
      !currentRecord ||
      (editingIncarnationRef.current &&
        currentRecord.createdAt &&
        currentRecord.createdAt !== editingIncarnationRef.current)
    ) {
      formSessionRef.current += 1
      avatarDecodeSeqRef.current += 1
      resetFormState()
      setFormMode(null)
    }
  }, [coordinator, formMode, state.agentsSnapshot, userPersonas])

  // R2-P2-03 & R3-P2-06: Surface late background text/avatar failures arriving after remounting the edit form.
  useEffect(() => {
    if (formMode?.kind !== 'edit') return
    const personaId = formMode.personaId
    return coordinator.subscribePersona(personaId, () => {
      if (!mountedRef.current || editingIdRef.current !== personaId) return
      const slot = coordinator.peekPersonaSlot(personaId)
      if (!slot) return
      if (slot.confirmed) {
        confirmedRef.current.set(personaId, slot.confirmed)
      }
      if (slot.failedAvatarError) {
        setAvatarError(slot.failedAvatarError)
      }
      if (slot.failedDraft) {
        setFormError(slot.failedDraft.errorMessage)
        const confirmed = slot.confirmed ?? confirmedRef.current.get(personaId)
        if (confirmed) {
          setQueuedText(prev => {
            if (!prev) return prev
            return {
              displayName:
                slot.failedDraft?.displayName !== undefined &&
                prev.displayName === slot.failedDraft.displayName
                  ? confirmed.displayName
                  : prev.displayName,
              bio:
                slot.failedDraft?.bio !== undefined && prev.bio === slot.failedDraft.bio
                  ? confirmed.bio
                  : prev.bio,
            }
          })
        }
      } else if (!coordinator.hasPendingPersonaTask(personaId)) {
        setFormError(null)
      }
    })
  }, [coordinator, formMode])

  // ── Derived form state ──
  const trimmedName = displayName.trim()
  const trimmedSlug = slug.trim()
  const trimmedBioValue = bio.trim()
  const isNameValid = trimmedName.length >= 1 && trimmedName.length <= MAX_DISPLAY_NAME_LENGTH
  const isSlugValid =
    formMode?.kind !== 'create' || trimmedSlug.length === 0 || isValidAgentSlug(trimmedSlug)
  const isBioValid = bio.length <= MAX_BIO_LENGTH
  const preparedAvatar = avatarDraft?.kind === 'upload' ? avatarDraft.payload : null
  const presetAvatar = avatarDraft?.kind === 'preset' ? avatarDraft.value : null
  const editingPersonaId = formMode?.kind === 'edit' ? formMode.personaId : null
  const editSaving = editingPersonaId !== null && (pendingCounts[editingPersonaId] ?? 0) > 0

  const isEditDirty =
    formMode?.kind === 'edit' &&
    queuedText !== null &&
    (trimmedName !== queuedText.displayName ||
      trimmedBioValue !== queuedText.bio ||
      (avatarDraft !== null && avatarDraft !== queuedAvatar))
  const isCreateDirty =
    formMode?.kind === 'create' &&
    (trimmedName.length > 0 ||
      trimmedSlug.length > 0 ||
      trimmedBioValue.length > 0 ||
      avatarDraft !== null)
  const isFormDirty = isEditDirty || isCreateDirty

  useEffect(() => {
    onDirtyChange?.(isFormDirty)
    return () => {
      onDirtyChange?.(false)
    }
  }, [isFormDirty, onDirtyChange])

  const canCreate =
    profilesAvailable &&
    formMode?.kind === 'create' &&
    isNameValid &&
    isSlugValid &&
    isBioValid &&
    !submitting &&
    !avatarBusy

  const previewAvatarSrc = preparedAvatar
    ? preparedAvatar.dataUrl
    : presetAvatar !== null
      ? presetAvatar
      : avatarDraft?.kind === 'clear'
        ? undefined
        : existingAvatar

  // ── Autosave queue for existing personas ──

  const runSave = async (
    personaId: string,
    boundSlot: ReturnType<typeof coordinator.getPersonaSlot>,
    change: PersonaSaveChange,
  ): Promise<PersonaSaveOutcome> => {
    if (!coordinator.isCurrentPersonaSlot(personaId, boundSlot)) {
      return {
        next: boundSlot.confirmed ?? { displayName: '', bio: '', avatar: undefined },
        changed: false,
      }
    }
    const base = boundSlot.confirmed ?? confirmedRef.current.get(personaId)
    if (!base) {
      throw new Error(`User persona "${personaId}" is not loaded.`)
    }
    const patch: { displayName?: string; bio?: string; avatar?: string | null } = {}
    if (change.displayName !== undefined && change.displayName !== base.displayName) {
      patch.displayName = change.displayName
    }
    if (change.bio !== undefined && change.bio !== base.bio) {
      patch.bio = change.bio
    }
    const avatar = change.avatar
    if (avatar?.kind === 'preset' && avatar.value !== base.avatar) {
      patch.avatar = avatar.value
    } else if (avatar?.kind === 'clear' && base.avatar !== undefined) {
      patch.avatar = null
    }

    let next = base
    let changed = false
    if (Object.keys(patch).length > 0) {
      const updated = await adapter.profiles.updateUserPersona(personaId, patch)
      if (!coordinator.isCurrentPersonaSlot(personaId, boundSlot)) {
        return { next: base, changed: false }
      }
      next = confirmedFromRecord(updated)
      boundSlot.confirmed = next
      confirmedRef.current.set(personaId, next)
      changed = true
    }
    if (avatar?.kind === 'upload') {
      const result = await adapter.profiles.uploadUserAvatar({
        personaId,
        mimeType: avatar.payload.mimeType,
        dataBase64: avatar.payload.dataBase64,
      })
      if (!coordinator.isCurrentPersonaSlot(personaId, boundSlot)) {
        return { next: base, changed: false }
      }
      next = { ...next, avatar: result.avatar }
      boundSlot.confirmed = next
      confirmedRef.current.set(personaId, next)
      changed = true
    }
    return { next, changed }
  }

  const handleSaveSuccess = (
    personaId: string,
    boundSlot: ReturnType<typeof coordinator.getPersonaSlot>,
    change: PersonaSaveChange,
    outcome: PersonaSaveOutcome,
  ): void => {
    if (!coordinator.isCurrentPersonaSlot(personaId, boundSlot)) return
    const cleared: ('displayName' | 'bio')[] = []
    if (change.displayName !== undefined) cleared.push('displayName')
    if (change.bio !== undefined) cleared.push('bio')
    if (cleared.length > 0) {
      coordinator.clearPersonaFailedFields(personaId, cleared, boundSlot)
    }
    if (change.avatar) {
      boundSlot.failedAvatarError = null
    }
    if (!mountedRef.current) return
    if (editingIdRef.current === personaId) {
      if (change.displayName !== undefined || change.bio !== undefined) {
        if (!boundSlot.failedDraft) {
          setFormError(null)
        }
      }
      // Late responses never touch the text draft; only settle the avatar draft they belong to.
      if (change.avatar && avatarDraftRef.current === change.avatar) {
        setAvatarDraft(null)
        setQueuedAvatar(null)
        setExistingAvatar(outcome.next.avatar)
        setAvatarError(null)
        setAvatarDeferredWarning(null)
      }
    }
    if (outcome.changed) {
      savedNotice.notifySaved(t('memoryPage.identities.saved'))
    }
  }

  const handleSaveFailure = (
    personaId: string,
    boundSlot: ReturnType<typeof coordinator.getPersonaSlot>,
    change: PersonaSaveChange,
    fieldSeqs: Partial<{ readonly displayName: number; readonly bio: number }>,
    err: unknown,
  ): void => {
    if (!coordinator.isCurrentPersonaSlot(personaId, boundSlot)) return
    const confirmed = boundSlot.confirmed ?? confirmedRef.current.get(personaId)
    const enqueued = enqueuedRef.current.get(personaId)
    if (confirmed && enqueued) {
      const reverted = revertFailedFields(enqueued, change, confirmed)
      enqueuedRef.current.set(personaId, reverted)
    }
    // R4-P1-09: Delete failed field from `queuedIntent` (NEVER backfill confirmed value!) so reopening
    // restores `failedDraft` cleanly even when another field (e.g. bio) is still queued!
    if (
      change.displayName !== undefined &&
      boundSlot.queuedIntent.displayName === change.displayName &&
      fieldSeqs.displayName === boundSlot.fieldSeqs.displayName
    ) {
      delete boundSlot.queuedIntent.displayName
    }
    if (
      change.bio !== undefined &&
      boundSlot.queuedIntent.bio === change.bio &&
      fieldSeqs.bio === boundSlot.fieldSeqs.bio
    ) {
      delete boundSlot.queuedIntent.bio
    }
    const errMsg = t('memoryPage.identities.saveFailed', { error: formatErrorMessage(err) })
    if (change.displayName !== undefined || change.bio !== undefined) {
      coordinator.recordPersonaFailure(
        personaId,
        {
          ...(change.displayName !== undefined ? { displayName: change.displayName } : {}),
          ...(change.bio !== undefined ? { bio: change.bio } : {}),
        },
        errMsg,
        { slot: boundSlot, fieldSeqs },
      )
    } else if (change.avatar) {
      boundSlot.errorSeq += 1
      boundSlot.failedAvatarError = mapAvatarError(err, t)
      coordinator.emitPersona(personaId)
    }
    if (!mountedRef.current || editingIdRef.current !== personaId) return
    if (confirmed) {
      // Draft stays as typed; marking the queue back to "confirmed" keeps the field dirty for retry.
      setQueuedText(prev => (prev ? revertFailedFields(prev, change, confirmed) : prev))
    }
    if (change.avatar) {
      const failedAvatar = change.avatar
      setQueuedAvatar(prev => (prev === failedAvatar ? null : prev))
      setAvatarError(mapAvatarError(err, t))
    }
    if (
      (change.displayName !== undefined || change.bio !== undefined) &&
      boundSlot.failedDraft
    ) {
      setFormError(boundSlot.failedDraft.errorMessage)
    }
  }

  const enqueueSave = (personaId: string, change: PersonaSaveChange): Promise<boolean> => {
    const rec = userPersonas.find(p => p.personaId === personaId)
    const slot = coordinator.getPersonaSlot(personaId, rec?.createdAt ?? editingIncarnationRef.current)
    const confirmed = slot.confirmed ?? confirmedRef.current.get(personaId)
    const fieldSeqs: { displayName?: number; bio?: number } = {}
    if (change.displayName !== undefined) {
      slot.fieldSeqs.displayName += 1
      fieldSeqs.displayName = slot.fieldSeqs.displayName
    }
    if (change.bio !== undefined) {
      slot.fieldSeqs.bio += 1
      fieldSeqs.bio = slot.fieldSeqs.bio
    }
    const prevEnqueued = enqueuedRef.current.get(personaId) ?? {
      displayName: slot.queuedIntent.displayName ?? confirmed?.displayName ?? '',
      bio: slot.queuedIntent.bio ?? confirmed?.bio ?? '',
    }
    if (confirmed || slot.queuedIntent.displayName !== undefined || slot.queuedIntent.bio !== undefined) {
      const nextEnqueued: PersonaTextFields = {
        displayName: change.displayName ?? prevEnqueued.displayName,
        bio: change.bio ?? prevEnqueued.bio,
      }
      enqueuedRef.current.set(personaId, nextEnqueued)
      if (change.displayName !== undefined) slot.queuedIntent.displayName = change.displayName
      if (change.bio !== undefined) slot.queuedIntent.bio = change.bio
      if (editingIdRef.current === personaId) {
        // R3-P1-09: Only advance queuedText for fields in this change so untouched fields stay aligned with their local value.
        setQueuedText(prev =>
          prev
            ? {
                displayName: change.displayName ?? prev.displayName,
                bio: change.bio ?? prev.bio,
              }
            : nextEnqueued,
        )
      }
    }
    if (change.avatar) {
      slot.failedAvatarError = null
      if (editingIdRef.current === personaId) {
        setQueuedAvatar(change.avatar)
      }
    }
    if (mountedRef.current) {
      setPendingCounts(prev => ({ ...prev, [personaId]: (prev[personaId] ?? 0) + 1 }))
    }

    const task = coordinator.enqueuePersonaTask(
      personaId,
      () => runSave(personaId, slot, change),
      { slot },
    )
    void task
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (!coordinator.hasPendingPersonaTask(personaId) && coordinator.isCurrentPersonaSlot(personaId, slot)) {
          enqueuedRef.current.delete(personaId)
          slot.queuedIntent = {}
        }
        if (mountedRef.current) {
          setPendingCounts(prev => {
            const nextCount = (prev[personaId] ?? 1) - 1
            const next = { ...prev }
            if (nextCount > 0) next[personaId] = nextCount
            else delete next[personaId]
            return next
          })
        }
      })
    return task.then(
      outcome => {
        handleSaveSuccess(personaId, slot, change, outcome)
        return true
      },
      (err: unknown) => {
        handleSaveFailure(personaId, slot, change, fieldSeqs, err)
        return false
      },
    )
  }

  /** Collect every genuinely locally-edited or failed-retry field into one dirty-diff change (`R3-P1-09`). */
  const buildEditChange = (): PersonaSaveChange | null => {
    if (formMode?.kind !== 'edit' || !queuedText) return null
    const touched = localTouchedFieldsRef.current
    const slot = coordinator.peekPersonaSlot(formMode.personaId)
    const change: { displayName?: string; bio?: string; avatar?: AvatarDraft } = {}
    if (
      (touched.has('displayName') || slot?.failedDraft?.displayName !== undefined) &&
      isNameValid &&
      trimmedName !== queuedText.displayName
    ) {
      change.displayName = trimmedName
    }
    if (
      (touched.has('bio') || slot?.failedDraft?.bio !== undefined) &&
      isBioValid &&
      trimmedBioValue !== queuedText.bio
    ) {
      change.bio = trimmedBioValue
    }
    if (avatarDraft !== null && avatarDraft !== queuedAvatar && !avatarBusy) {
      change.avatar = avatarDraft
    }
    return Object.keys(change).length > 0 ? change : null
  }

  /** Clear stale failedDraft entries when the user reverts a failed field back to confirmed (`R2-P2-03`). */
  const settleRevertedFailedFields = (personaId: string): void => {
    const slot = coordinator.getPersonaSlot(personaId)
    const confirmed = slot.confirmed ?? confirmedRef.current.get(personaId)
    if (!slot.failedDraft || !confirmed) return
    const cleared: ('displayName' | 'bio')[] = []
    if (slot.failedDraft.displayName !== undefined && trimmedName === confirmed.displayName) {
      cleared.push('displayName')
    }
    if (slot.failedDraft.bio !== undefined && trimmedBioValue === confirmed.bio) {
      cleared.push('bio')
    }
    if (cleared.length > 0) {
      coordinator.clearPersonaFailedFields(personaId, cleared)
      if (!coordinator.getPersonaSlot(personaId).failedDraft) {
        setFormError(null)
      }
    }
  }

  const flushEditDraft = (): void => {
    if (formMode?.kind !== 'edit') return
    settleRevertedFailedFields(formMode.personaId)
    const change = buildEditChange()
    if (change) {
      void enqueueSave(formMode.personaId, change)
    }
  }

  const commitEditField = (field: 'displayName' | 'bio'): void => {
    if (formMode?.kind !== 'edit' || !queuedText) return
    const personaId = formMode.personaId
    if (field === 'displayName') {
      setNameTouched(true)
      if (!isNameValid) return
      if (trimmedName === queuedText.displayName) {
        settleRevertedFailedFields(personaId)
        return
      }
      coordinator.clearPersonaFailedFields(personaId, ['displayName'])
      void enqueueSave(personaId, { displayName: trimmedName })
      return
    }
    if (!isBioValid) return
    if (trimmedBioValue === queuedText.bio) {
      settleRevertedFailedFields(personaId)
      return
    }
    coordinator.clearPersonaFailedFields(personaId, ['bio'])
    void enqueueSave(personaId, { bio: trimmedBioValue })
  }

  const commitEditAvatar = (draft: AvatarDraft): void => {
    if (formMode?.kind !== 'edit') return
    void enqueueSave(formMode.personaId, { avatar: draft })
  }

  // ── Form open / close ──

  const openCreateForm = (): void => {
    flushEditDraft()
    formSessionRef.current += 1
    avatarDecodeSeqRef.current += 1
    resetFormState()
    setSetDefaultOnCreate(userPersonas.length === 0)
    setFormMode({ kind: 'create' })
  }

  const openEditForm = (persona: ApsisUserPersonaRecordLike): void => {
    flushEditDraft()
    formSessionRef.current += 1
    editInputSeqRef.current += 1
    avatarDecodeSeqRef.current += 1
    resetFormState()
    const personaId = persona.personaId
    editingIncarnationRef.current = persona.createdAt ?? null
    const slot = coordinator.getPersonaSlot(personaId, persona.createdAt ?? null)
    const hasPending = coordinator.hasPendingPersonaTask(personaId)
    if (!hasPending || !slot.confirmed) {
      const freshConfirmed = confirmedFromRecord(persona)
      slot.confirmed = freshConfirmed
      confirmedRef.current.set(personaId, freshConfirmed)
    } else {
      confirmedRef.current.set(personaId, slot.confirmed)
    }
    const confirmed = slot.confirmed!
    // R3-P1-08: Newer pending queued intent takes precedence over older failedDraft!
    const pendingDisplayName = hasPending ? slot.queuedIntent.displayName : undefined
    const pendingBio = hasPending ? slot.queuedIntent.bio : undefined
    const queuedDisplayName =
      pendingDisplayName ??
      enqueuedRef.current.get(personaId)?.displayName ??
      confirmed.displayName
    const queuedBio =
      pendingBio ?? enqueuedRef.current.get(personaId)?.bio ?? confirmed.bio
    const failed = slot.failedDraft
    const initialDisplayName = pendingDisplayName ?? failed?.displayName ?? confirmed.displayName
    const initialBio = pendingBio ?? failed?.bio ?? confirmed.bio
    setDisplayName(initialDisplayName)
    setSlug(personaId)
    setBio(initialBio)
    setExistingAvatar(confirmed.avatar)
    setQueuedText({ displayName: queuedDisplayName, bio: queuedBio })
    if (failed?.errorMessage) {
      setFormError(failed.errorMessage)
    }
    if (slot.failedAvatarError) {
      setAvatarError(slot.failedAvatarError)
    }
    setFormMode({ kind: 'edit', personaId })
  }

  const closeForm = (): void => {
    formSessionRef.current += 1
    avatarDecodeSeqRef.current += 1
    resetFormState()
    setFormMode(null)
  }

  const handleEditDone = async (): Promise<void> => {
    if (formMode?.kind !== 'edit') return
    if (avatarBusyRef.current) return
    setNameTouched(true)
    if (!isNameValid || !isBioValid) return
    const personaId = formMode.personaId
    const slot = coordinator.getPersonaSlot(personaId, editingIncarnationRef.current)
    const session = formSessionRef.current
    const inputSeqAtDone = editInputSeqRef.current
    // R3-P2-06: Track per-persona errorSeq so another persona's unrelated failure never blocks Done here.
    const errorSeq = slot.errorSeq
    // R4-P2-06: If a restored `failedAvatarError` has no in-memory avatar draft to retry, acknowledging Done clears it cleanly.
    if (avatarDraft === null && slot.failedAvatarError && !slot.failedDraft) {
      slot.failedAvatarError = null
      setAvatarError(null)
    }
    settleRevertedFailedFields(personaId)
    flushEditDraft()
    await coordinator.waitPersonaIdle(personaId)
    if (!mountedRef.current || formSessionRef.current !== session) return
    if (!coordinator.isCurrentPersonaSlot(personaId, slot)) {
      closeForm()
      return
    }
    // P2-05 & R2-P2-04: If the user typed new edits or started an avatar decode/selection while waiting, keep form open.
    if (avatarBusyRef.current) return
    if (editInputSeqRef.current !== inputSeqAtDone) return
    if (slot.errorSeq !== errorSeq) return
    if (slot.failedDraft || slot.failedAvatarError) return
    closeForm()
  }

  const handleAvatarFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return

    editInputSeqRef.current += 1
    const session = formSessionRef.current
    const editPersonaId = formMode?.kind === 'edit' ? formMode.personaId : null
    const decodeSeq = ++avatarDecodeSeqRef.current
    const isCurrentDecode = (): boolean =>
      mountedRef.current &&
      formSessionRef.current === session &&
      avatarDecodeSeqRef.current === decodeSeq

    setAvatarError(null)
    setAvatarDeferredWarning(null)
    updateAvatarBusy(true)
    try {
      const prepared = await prepareAvatarUploadPayload(file)
      if (!isCurrentDecode()) return
      const draft: AvatarDraft = { kind: 'upload', payload: prepared }
      setAvatarDraft(draft)
      if (editPersonaId !== null) {
        void enqueueSave(editPersonaId, { avatar: draft })
      }
    } catch (err) {
      if (isCurrentDecode()) {
        setAvatarError(mapAvatarError(err, t))
      }
    } finally {
      if (isCurrentDecode()) {
        updateAvatarBusy(false)
      }
    }
  }

  const applyAvatarDraft = (draft: AvatarDraft): void => {
    editInputSeqRef.current += 1
    setAvatarDraft(draft)
    setAvatarError(null)
    commitEditAvatar(draft)
  }

  // ── Create (explicit button) ──

  const handleCreate = async (): Promise<void> => {
    if (formMode?.kind !== 'create' || !canCreate) return

    const session = formSessionRef.current
    const isStale = (): boolean => !mountedRef.current || formSessionRef.current !== session

    setSubmitting(true)
    setFormError(null)
    setAvatarDeferredWarning(null)
    setNotice(null)

    const avatarToUpload = preparedAvatar
    const defaultNotice: NoticeState = {
      tone: 'warn',
      message: t('memoryPage.identities.defaultDeferredError'),
    }

    try {
      const created = await adapter.profiles.createUserPersona({
        displayName: trimmedName,
        ...(trimmedBioValue ? { bio: trimmedBioValue } : {}),
        ...(trimmedSlug ? { personaId: trimmedSlug } : {}),
        ...(presetAvatar && !avatarToUpload ? { avatar: presetAvatar } : {}),
      })
      if (isStale()) return

      // Complete committed create side effects (set default + avatar upload) even if user switches form cards mid-flight;
      // only gate UI state mutations with isStale() so another open form is never clobbered.
      let defaultFailed = false
      if (setDefaultOnCreate) {
        try {
          await adapter.profiles.setActiveUserPersona(created.personaId)
        } catch {
          defaultFailed = true
        }
      }

      if (avatarToUpload) {
        try {
          const uploaded = await adapter.profiles.uploadUserAvatar({
            personaId: created.personaId,
            mimeType: avatarToUpload.mimeType,
            dataBase64: avatarToUpload.dataBase64,
          })
          confirmedRef.current.set(created.personaId, {
            ...confirmedFromRecord(created),
            avatar: uploaded.avatar,
          })
          if (isStale()) return
          closeForm()
          if (defaultFailed) setNotice(defaultNotice)
          else savedNotice.notifySaved(t('memoryPage.identities.created'))
        } catch (uploadErr) {
          if (isStale()) return
          const detail = mapAvatarError(uploadErr, t)
          // Persona exists: switch to the autosave edit form; the still-dirty avatar draft retries on Done.
          const confirmed = confirmedFromRecord(created)
          confirmedRef.current.set(created.personaId, confirmed)
          setFormMode({ kind: 'edit', personaId: created.personaId })
          setDisplayName(confirmed.displayName)
          setSlug(created.personaId)
          setBio(confirmed.bio)
          setExistingAvatar(confirmed.avatar)
          setQueuedText({ displayName: confirmed.displayName, bio: confirmed.bio })
          setQueuedAvatar(null)
          setAvatarDeferredWarning(`${t('memoryPage.identities.avatarDeferredError')} (${detail})`)
          if (defaultFailed) setNotice(defaultNotice)
        }
      } else {
        if (isStale()) return
        closeForm()
        if (defaultFailed) setNotice(defaultNotice)
        else savedNotice.notifySaved(t('memoryPage.identities.created'))
      }
    } catch (err) {
      if (!isStale()) {
        setFormError(formatErrorMessage(err))
      }
    } finally {
      if (!isStale()) {
        setSubmitting(false)
      }
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setNameTouched(true)
    if (formMode?.kind === 'edit') {
      // Enter inside an existing persona commits immediately (no explicit Save button).
      flushEditDraft()
      return
    }
    void handleCreate()
  }

  // ── Card actions ──

  const handleSetDefault = async (personaId: string): Promise<void> => {
    if (busyPersonaId !== null || clearingDefault) return
    setBusyPersonaId(personaId)
    setNotice(null)
    try {
      await adapter.profiles.setActiveUserPersona(personaId)
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) {
        setBusyPersonaId(null)
      }
    }
  }

  const handleClearDefault = async (): Promise<void> => {
    if (clearingDefault || busyPersonaId !== null) return
    setClearingDefault(true)
    setNotice(null)
    try {
      await adapter.profiles.setActiveUserPersona(null)
    } catch (err) {
      if (mountedRef.current) {
        setNotice({ tone: 'danger', message: formatErrorMessage(err) })
      }
    } finally {
      if (mountedRef.current) {
        setClearingDefault(false)
      }
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!deleteTarget || deleteBusy) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      await adapter.profiles.deleteUserPersona(deleteTarget.personaId)
      confirmedRef.current.delete(deleteTarget.personaId)
      coordinator.deletePersonaSlot(deleteTarget.personaId)
      if (!mountedRef.current) return
      if (formMode?.kind === 'edit' && formMode.personaId === deleteTarget.personaId) {
        closeForm()
      }
      setDeleteTarget(null)
      savedNotice.notifySaved(t('memoryPage.identities.deleted'))
    } catch (err) {
      if (mountedRef.current) {
        setDeleteError(formatErrorMessage(err))
      }
    } finally {
      if (mountedRef.current) {
        setDeleteBusy(false)
      }
    }
  }

  const savedPill = (
    <span
      className={cx(css.savedPill, savedNotice.visible && css.savedPillVisible)}
      role="status"
      aria-live="polite"
      aria-hidden={!savedNotice.visible}
      data-testid="user-personas-saved-notice"
      data-visible={savedNotice.visible ? 'true' : 'false'}
    >
      <svg
        className={css.savedPillIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3.25 8.4L6.5 11.6L12.75 4.8" />
      </svg>
      <span>{savedNotice.label ?? t('memoryPage.identities.saved')}</span>
    </span>
  )

  if (!profilesAvailable) {
    return (
      <div className={css.root} data-testid="user-personas-view">
        <SettingsSectionHeader
          title={t('memoryPage.identities.title')}
          subtitle={t('memoryPage.identities.subtitle')}
        />
        <SettingsEmptyState message={t('memoryPage.identities.unavailable')} />
      </div>
    )
  }

  const editingRecord =
    editingPersonaId !== null ? userPersonas.find(p => p.personaId === editingPersonaId) : undefined

  const renderForm = (): ReactNode => {
    if (!formMode) return null
    const isEdit = formMode.kind === 'edit'
    const inputsDisabled = submitting
    return (
      <SettingsCard
        title={
          isEdit
            ? t('memoryPage.identities.editTitle', {
                name: editingRecord?.displayName ?? queuedText?.displayName ?? trimmedName,
              })
            : t('memoryPage.identities.create')
        }
        className={isEdit ? css.editCard : undefined}
        data-testid="user-persona-form-card"
      >
        {avatarDeferredWarning && (
          <SettingsBanner tone="warn" data-testid="user-persona-avatar-deferred-error">
            {avatarDeferredWarning}
          </SettingsBanner>
        )}

        {formError && (
          <SettingsBanner tone="danger" data-testid="user-persona-form-error">
            {formError}
          </SettingsBanner>
        )}

        <form
          className={css.form}
          data-testid="user-persona-form"
          data-mode={formMode.kind}
          onSubmit={handleSubmit}
          noValidate
        >
          {/* Avatar Picker */}
          <div className={css.avatarRow}>
            <div className={css.avatarAnchor} ref={avatarAnchorRef}>
              <input
                ref={avatarInputRef}
                type="file"
                accept={AVATAR_ACCEPT_ATTRIBUTE}
                className={css.hiddenFileInput}
                data-testid="user-persona-avatar-input"
                onChange={e => void handleAvatarFileChange(e)}
              />
              <button
                type="button"
                className={css.avatarTriggerBtn}
                disabled={submitting || avatarBusy}
                aria-expanded={avatarPickerOpen}
                aria-haspopup="dialog"
                title={t('avatarPicker.title')}
                aria-label={t('avatarPicker.title')}
                data-testid="user-persona-avatar-upload"
                onClick={() => setAvatarPickerOpen(prev => !prev)}
              >
                <AgentAvatarBadge
                  displayName={trimmedName || trimmedSlug || 'U'}
                  avatar={previewAvatarSrc}
                  size="lg"
                />
              </button>
              <AvatarPickerPopover
                open={avatarPickerOpen}
                currentAvatar={previewAvatarSrc}
                anchorRef={avatarAnchorRef}
                busy={submitting || avatarBusy}
                t={t}
                data-testid="user-persona-avatar-popover"
                onSelectPreset={val => applyAvatarDraft({ kind: 'preset', value: val })}
                onUploadClick={() => {
                  avatarInputRef.current?.click()
                }}
                onClear={previewAvatarSrc ? () => applyAvatarDraft({ kind: 'clear' }) : undefined}
                onClose={() => setAvatarPickerOpen(false)}
              />
            </div>
            {avatarError && (
              <div className={css.avatarMeta}>
                <p className={css.fieldError} role="alert" data-testid="user-persona-avatar-error">
                  {avatarError}
                </p>
              </div>
            )}
          </div>

          <SettingsRow
            label={t('memoryPage.identities.name')}
            htmlFor={displayNameId}
            stacked
            control={
              <div className={css.fieldStack}>
                <SettingsInput
                  id={displayNameId}
                  required
                  maxLength={MAX_DISPLAY_NAME_LENGTH}
                  value={displayName}
                  disabled={inputsDisabled}
                  placeholder={t('memoryPage.identities.namePlaceholder')}
                  data-testid="user-persona-name-input"
                  onChange={e => {
                    editInputSeqRef.current += 1
                    localTouchedFieldsRef.current.add('displayName')
                    setNameTouched(true)
                    setDisplayName(e.target.value)
                  }}
                  onBlur={isEdit ? () => commitEditField('displayName') : undefined}
                />
                {nameTouched && !trimmedName && (
                  <p className={css.fieldError} role="alert" data-testid="user-persona-name-error">
                    {t('memoryPage.identities.nameRequired')}
                  </p>
                )}
                <div className={css.counterLine}>
                  {`${String(displayName.length)} / ${String(MAX_DISPLAY_NAME_LENGTH)}`}
                </div>
              </div>
            }
          />

          {formMode.kind === 'create' && (
            <SettingsRow
              label={
                <span className={css.labelWithHelp}>
                  <span>{t('memoryPage.identities.slug')}</span>
                  <FieldHelpTip
                    text={t('agentProfile.field.agentIdImmutableHint')}
                    data-testid="user-persona-slug-help"
                  />
                </span>
              }
              htmlFor={slugId}
              stacked
              control={
                <div className={css.fieldStack}>
                  <SettingsInput
                    id={slugId}
                    mono
                    maxLength={48}
                    value={slug}
                    disabled={inputsDisabled}
                    placeholder={t('memoryPage.identities.slugPlaceholder')}
                    data-testid="user-persona-slug-input"
                    onChange={e => setSlug(e.target.value.toLowerCase())}
                  />
                  {trimmedSlug.length > 0 && !isSlugValid && (
                    <p className={css.fieldError} role="alert" data-testid="user-persona-slug-error">
                      {t('agentProfile.field.agentIdInvalid')}
                    </p>
                  )}
                </div>
              }
            />
          )}

          <SettingsRow
            label={t('memoryPage.identities.bio')}
            htmlFor={bioId}
            stacked
            control={
              <div className={css.fieldStack}>
                <MemoryTextarea
                  id={bioId}
                  rows={3}
                  maxLength={MAX_BIO_LENGTH}
                  value={bio}
                  disabled={inputsDisabled}
                  placeholder={t('memoryPage.identities.bioPlaceholder')}
                  data-testid="user-persona-bio-input"
                  onChange={e => {
                    editInputSeqRef.current += 1
                    localTouchedFieldsRef.current.add('bio')
                    setBio(e.target.value)
                  }}
                  onBlur={isEdit ? () => commitEditField('bio') : undefined}
                />
                <div className={css.counterLine}>
                  {`${String(bio.length)} / ${String(MAX_BIO_LENGTH)}`}
                </div>
              </div>
            }
          />

          {formMode.kind === 'create' && (
            <SettingsCheckbox
              id={defaultOnCreateId}
              checked={setDefaultOnCreate}
              disabled={submitting}
              label={t('memoryPage.identities.setDefaultOnCreate')}
              data-testid="user-persona-default-on-create"
              onChange={setSetDefaultOnCreate}
            />
          )}

          {isEdit ? (
            <div className={cx(css.formFooter, css.formFooterEdit)}>
              <span
                className={css.autosaveStatus}
                aria-live="polite"
                data-testid="user-persona-autosave-status"
                data-saving={editSaving ? 'true' : 'false'}
              >
                {editSaving
                  ? t('memoryPage.identities.saving')
                  : t('memoryPage.identities.autosaveHint')}
              </span>
              <SettingsButton
                size="sm"
                variant="default"
                disabled={avatarBusy}
                data-testid="user-persona-form-done"
                onClick={() => void handleEditDone()}
              >
                {t('memoryPage.identities.done')}
              </SettingsButton>
            </div>
          ) : (
            <div className={css.formFooter}>
              <SettingsButton
                size="sm"
                variant="ghost"
                disabled={submitting}
                data-testid="user-persona-form-cancel"
                onClick={closeForm}
              >
                {t('memoryPage.identities.cancel')}
              </SettingsButton>
              <SettingsButton
                type="submit"
                size="sm"
                variant={canCreate ? 'primary' : 'default'}
                disabled={!canCreate}
                data-testid="user-persona-form-submit"
              >
                {submitting
                  ? t('memoryPage.identities.creating')
                  : t('memoryPage.identities.createSubmit')}
              </SettingsButton>
            </div>
          )}
        </form>
      </SettingsCard>
    )
  }

  return (
    <div className={css.root} data-testid="user-personas-view">
      <SettingsSectionHeader
        title={t('memoryPage.identities.title')}
        subtitle={t('memoryPage.identities.subtitle')}
        actions={
          <div className={css.headerActions}>
            {savedPill}
            {!formMode && (
              <SettingsButton
                size="sm"
                variant="primary"
                disabled={submitting}
                data-testid="user-persona-create-btn"
                onClick={openCreateForm}
              >
                {t('memoryPage.identities.create')}
              </SettingsButton>
            )}
          </div>
        }
      />

      {notice && (
        <SettingsBanner
          tone={notice.tone}
          data-testid="user-personas-notice"
          action={
            <SettingsButton
              size="sm"
              variant="ghost"
              data-testid="user-personas-notice-dismiss"
              onClick={() => setNotice(null)}
            >
              {t('memoryPage.memories.dismissNotice')}
            </SettingsButton>
          }
        >
          {notice.message}
        </SettingsBanner>
      )}

      {/* Create form (top) — or an edit form whose card is not in the list yet */}
      {(formMode?.kind === 'create' || (formMode?.kind === 'edit' && !editingRecord)) &&
        renderForm()}

      {/* Saved User Personas List */}
      {userPersonas.length === 0 ? (
        !formMode && (
          <div className={css.emptyCard} data-testid="user-personas-empty">
            <h3 className={css.emptyTitle}>{t('memoryPage.identities.emptyTitle')}</h3>
            <p className={css.emptyDesc}>{t('memoryPage.identities.empty')}</p>
            <SettingsButton
              size="sm"
              variant="default"
              data-testid="user-persona-empty-create-btn"
              onClick={openCreateForm}
            >
              {t('memoryPage.identities.create')}
            </SettingsButton>
          </div>
        )
      ) : (
        <div className={css.personaList} data-testid="user-personas-list">
          {userPersonas.map(persona => {
            if (editingPersonaId === persona.personaId) {
              // Existing persona expands in place into its autosave editor
              return <div key={persona.personaId}>{renderForm()}</div>
            }
            const isActive = persona.personaId === activeUserPersonaId
            const isBusy = busyPersonaId === persona.personaId

            return (
              <article
                key={persona.personaId}
                className={cx(css.personaCard, isActive && css.personaCardActive)}
                data-testid={`user-persona-card-${persona.personaId}`}
                data-active={isActive ? 'true' : 'false'}
              >
                <div className={css.personaIdentity}>
                  <AgentAvatarBadge
                    displayName={persona.displayName}
                    avatar={persona.avatar}
                    size="md"
                  />
                  <div className={css.personaMeta}>
                    <div className={css.personaTitleRow}>
                      <h3 className={css.personaName}>{persona.displayName}</h3>
                      <code className={css.personaSlug}>{persona.personaId}</code>
                      {isActive && (
                        <SettingsBadge tone="neutral">
                          {t('memoryPage.identities.defaultBadge')}
                        </SettingsBadge>
                      )}
                    </div>
                    {persona.bio.trim() && <p className={css.personaBio}>{persona.bio.trim()}</p>}
                  </div>
                </div>

                <div className={css.personaActions}>
                  {isActive ? (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={clearingDefault || busyPersonaId !== null}
                      data-testid="user-persona-clear-default-btn"
                      onClick={() => void handleClearDefault()}
                    >
                      {t('memoryPage.identities.clearDefault')}
                    </SettingsButton>
                  ) : (
                    <SettingsButton
                      size="sm"
                      variant="default"
                      disabled={isBusy || clearingDefault}
                      data-testid={`user-persona-set-default-${persona.personaId}`}
                      onClick={() => void handleSetDefault(persona.personaId)}
                    >
                      {t('memoryPage.identities.setDefault')}
                    </SettingsButton>
                  )}
                  <SettingsButton
                    size="sm"
                    variant="default"
                    disabled={isBusy}
                    ariaLabel={t('memoryPage.identities.editAria', { name: persona.displayName })}
                    data-testid={`user-persona-edit-${persona.personaId}`}
                    onClick={() => openEditForm(persona)}
                  >
                    {t('memoryPage.identities.edit')}
                  </SettingsButton>
                  <SettingsButton
                    size="sm"
                    variant="danger"
                    disabled={isBusy}
                    className={css.personaDeleteBtn}
                    ariaLabel={t('memoryPage.identities.deleteAria', { name: persona.displayName })}
                    data-testid={`user-persona-delete-${persona.personaId}`}
                    onClick={() => {
                      setDeleteTarget(persona)
                      setDeleteError(null)
                    }}
                  >
                    {t('memoryPage.identities.delete')}
                  </SettingsButton>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      <MemoryConfirmModal
        open={deleteTarget !== null}
        title={
          deleteTarget
            ? t('memoryPage.identities.deleteTitle', { name: deleteTarget.displayName })
            : ''
        }
        description={t('memoryPage.identities.deleteConfirm')}
        confirmLabel={t('memoryPage.identities.delete')}
        cancelLabel={t('memoryPage.identities.cancel')}
        confirmVariant="danger"
        busy={deleteBusy}
        error={deleteError}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => {
          setDeleteTarget(null)
          setDeleteError(null)
        }}
        data-testid="user-persona-delete-modal"
      />
    </div>
  )
}
