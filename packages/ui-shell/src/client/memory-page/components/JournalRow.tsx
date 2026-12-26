import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ShellTranslate } from '../../i18n.js'
import { SettingsBanner, SettingsButton } from '../../settings/components/SettingsControls.js'
import { isMemoryCasConflictError, type ApsisJournalEntryLike, type ApsisMemoryPageAdapter } from '../types.js'
import { formatErrorMessage, MemoryTextarea } from './MemoryPageShared.js'
import css from './MemoryBrowserTab.module.css'

export interface JournalAction {
  readonly entry: ApsisJournalEntryLike
  readonly kind: 'edit' | 'delete'
  readonly draft: string
}

interface JournalRowProps {
  readonly entry: ApsisJournalEntryLike
  readonly adapter: ApsisMemoryPageAdapter
  readonly agentId: string
  readonly t: ShellTranslate
  readonly search: boolean
  readonly enabled: boolean
  readonly action: JournalAction | null
  readonly onAction: (next: JournalAction | null) => void
  readonly onComplete: (message?: string) => void
}

export function JournalRow({
  entry, adapter, agentId, t, enabled, search, action, onAction, onComplete,
}: JournalRowProps): ReactNode {
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const active = action?.entry.entryId === entry.entryId
  const editing = active && action.kind === 'edit'
  const source = entry.src === 'solo' ? 'memoryPage.journal.solo'
    : entry.src === 'manual' ? 'memoryPage.memories.source.manual'
    : entry.src.startsWith('import_') ? 'memoryPage.memories.source.import'
    : 'memoryPage.journal.session'

  function begin(kind: JournalAction['kind']) {
    setError('')
    setConflict(false)
    onAction({ entry, kind, draft: entry.text })
  }

  async function commit() {
    if (!enabled || busy || !action || !active || conflict) return
    // Compare against the exact version the user saw when starting this edit/confirmation.
    const { entryId, fileSha256, text } = action.entry
    const expected = { agentId, entryId, expectedFileSha256: fileSha256, expectedText: text }
    setBusy(true)
    setError('')
    try {
      if (editing) await adapter.memory.updateJournalEntry({ ...expected, text: action.draft.trim() })
      else await adapter.memory.deleteJournalEntry(expected)
      if (mounted.current) onComplete(t(editing ? 'memoryPage.journal.updated' : 'memoryPage.journal.deleted'))
    } catch (err) {
      if (!mounted.current) return
      if (isMemoryCasConflictError(err)) setConflict(true)
      else if ((err as { code?: string })?.code === 'APSIS_MEMORY_BAD_REQUEST') {
        setError(t('memoryPage.journal.invalid'))
      } else setError(formatErrorMessage(err))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <article className={css.journalRow} data-testid={`journal-item-${entry.entryId}`} data-editing={editing || undefined}>
      <div className={css.inlineEditorFooter}>
        <div className={css.itemMeta}>
          <time className={css.journalDate} dateTime={entry.date}>{entry.date}</time>
          {search && <span>{t('memoryPage.memories.category.journal')}</span>}
          <span>{t(source)}</span>
        </div>
        {!active && (
          <div className={css.itemActions}>
            <SettingsButton size="sm" variant="ghost" disabled={!enabled || !!action} onClick={() => begin('edit')}>
              {t('memoryPage.memories.action.edit')}
            </SettingsButton>
            <SettingsButton size="sm" variant="ghost" disabled={!enabled || !!action} onClick={() => begin('delete')}>
              {t('memoryPage.journal.delete')}
            </SettingsButton>
          </div>
        )}
      </div>
      {editing ? (
        <MemoryTextarea
          autoFocus rows={Math.min(12, Math.max(4, action.draft.split('\n').length + 1))}
          aria-label={t('memoryPage.memories.action.edit')} disabled={busy}
          value={action.draft} onChange={event => onAction({ ...action, draft: event.target.value })}
        />
      ) : <p className={css.journalText}>{entry.text}</p>}
      {active && (
        <>
          {conflict && (
            <SettingsBanner tone="warn" action={
              <SettingsButton size="sm" onClick={() => onComplete()}>{t('memoryPage.common.refresh')}</SettingsButton>
            }>{t('memoryPage.journal.conflict')}</SettingsBanner>
          )}
          {error && <SettingsBanner tone="danger">{error}</SettingsBanner>}
          <div className={css.formActions}>
            <SettingsButton size="sm" variant={editing ? 'primary' : 'danger'}
              disabled={!enabled || busy || conflict || (editing && !action.draft.trim())}
              onClick={() => void commit()}>
              {t(editing ? 'memoryPage.common.save' : 'memoryPage.journal.confirm')}
            </SettingsButton>
            <SettingsButton size="sm" variant="ghost" disabled={busy} onClick={() => onAction(null)}>
              {t('memoryPage.common.cancel')}
            </SettingsButton>
          </div>
        </>
      )}
    </article>
  )
}
