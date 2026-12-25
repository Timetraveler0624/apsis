import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  cleanDraft, cleanReport, FEEDBACK_CATEGORIES, FEEDBACK_LIMITS,
  type FeedbackDiagnostics, type FeedbackReport, type FeedbackRedactionHints,
} from '@apsis-ai/core-infra/feedback-shared'
import { useApsisStoreSlice } from '../chat/apsis-stores.js'
import type { ShellTranslate } from '../i18n.js'
import type { SettingsPluginsSectionAdapter } from '../settings/types.js'
import glass from '../navigation/ApsisSessionActionModals.module.css'
import type { FeedbackRequest } from './entries.js'
import { downloadReport, githubIssue, submitReport } from './report.js'
import css from './FeedbackDialog.module.css'

interface Props {
  request: FeedbackRequest
  diagnostics?: FeedbackDiagnostics
  redaction?: FeedbackRedactionHints
  settings: SettingsPluginsSectionAdapter
  t: ShellTranslate
  pending: boolean
  onLoad(): void
  onKeep(): void
  onClose(): void
}

export function FeedbackDialog({
  request, diagnostics, redaction, settings, t, pending, onLoad, onKeep, onClose,
}: Props): ReactNode {
  const prefs = useApsisStoreSlice(settings.state, state => state?.generalPrefs)
  const dialog = useRef<HTMLDivElement>(null)
  const title = useId()
  const categoryId = useId()
  const [form, setForm] = useState<FeedbackReport>(() => ({
    ...cleanDraft({
      category: request.category ?? 'bug', title: request.title ?? '', description: request.description ?? '',
    }, redaction),
    source: request.source, contact: '', includeDiagnostics: !!diagnostics, diagnostics,
  }))
  const [expanded, setExpanded] = useState(false)
  const [sending, setSending] = useState(false)
  const [failure, setFailure] = useState('')
  const [receipt, setReceipt] = useState('')
  const [muting, setMuting] = useState(false)
  const [muteStatus, setMuteStatus] = useState('')
  const [fallbackStatus, setFallbackStatus] = useState('')
  const submitting = useRef<AbortController | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const composing = useRef(false)
  const report = useMemo(() => cleanReport(form, redaction), [form, redaction])
  const json = useMemo(() => JSON.stringify(report, null, 2), [report])
  const redacted = report.title !== form.title.trim() || report.description !== form.description.trim()
    || (report.contact ?? '') !== (form.contact ?? '').trim()
  const valid = !!report.title && !!report.description

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const node = dialog.current!
    node.querySelector<HTMLElement>('input[name="title"]')?.focus()
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        if (event.isComposing || event.keyCode === 229 || composing.current) return
        event.preventDefault()
        if (!submitting.current) closeRef.current()
      }
      if (event.key !== 'Tab') return
      const items = node.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled:not([type="radio"]), input[type="radio"]:checked:enabled, textarea:enabled',
      )
      const first = items[0] ?? node
      const last = items[items.length - 1] ?? node
      const active = document.activeElement
      if (active === node || !node.contains(active) || active === (event.shiftKey ? first : last)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      }
    }
    window.addEventListener('keydown', keydown, true)
    return () => {
      submitting.current?.abort()
      window.removeEventListener('keydown', keydown, true)
      if (previous?.isConnected) previous.focus?.()
    }
  }, [])

  useEffect(() => {
    if (receipt || sending) dialog.current?.focus()
  }, [receipt, sending])

  const mute = async () => {
    setMuting(true)
    try {
      await settings.setFeedbackProactiveSuggest(false)
      setMuteStatus(t('feedback.muted'))
    } catch {
      setMuteStatus(t('feedback.saveFailed'))
    } finally {
      setMuting(false)
    }
  }

  // No form submission, keyboard shortcut, effect or assistant event can dispatch the relay.
  const confirm = async () => {
    if (!valid || submitting.current || composing.current || receipt) return
    const controller = new AbortController()
    submitting.current = controller
    setFailure('')
    setSending(true)
    try {
      const message = await submitReport(report, controller.signal, t)
      if (!controller.signal.aborted) setReceipt(message)
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = error instanceof Error ? error.message : t('feedback.offline')
        setFailure(t('feedback.failure', { reason }))
      }
    } finally {
      submitting.current = null
      if (!controller.signal.aborted) setSending(false)
    }
  }

  const change = (patch: Partial<FeedbackReport>) => {
    setFallbackStatus('')
    setForm(prev => ({ ...prev, ...patch }))
  }
  const openGithub = () => {
    const { url, shortened } = githubIssue(report)
    setFallbackStatus(shortened ? t('feedback.githubShort') : '')
    window.open(url, '_blank', 'noopener,noreferrer')
  }
  const save = () => {
    try {
      downloadReport(json)
      setFallbackStatus('')
    } catch {
      setFallbackStatus(t('feedback.exportFailed'))
      setExpanded(true)
    }
  }

  return createPortal(
    <div className={glass.dialogBackdrop} data-apsis-modal-backdrop="true"
      data-apsis-feedback="true" data-apsis-theme={document.documentElement.getAttribute('data-apsis-theme') ?? undefined}>
      <div className={`${glass.dialogCard} ${css.editor}`} ref={dialog} tabIndex={-1}
        role="dialog" aria-modal="true" aria-labelledby={title}
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        onKeyDown={event => event.stopPropagation()}>
        <header>
          <h2 id={title} className={glass.dialogTitle}>{t('feedback.send')}</h2>
          {!receipt && request.source === 'assistant-draft' && <p className={css.note}>{t('feedback.assistant')}</p>}
        </header>
        {pending && (
          <div className={glass.dialogSafeNote} role="status">
            {t('feedback.pending')}
            <div className={css.row}>
              <button type="button" className={css.link} disabled={sending} onClick={onLoad}>{t('feedback.load')}</button>
              <button type="button" className={css.link} onClick={onKeep}>{t('feedback.keep')}</button>
            </div>
          </div>
        )}
        {receipt ? (
          <>
            <div role="status">{receipt}</div>
            <div className={glass.dialogActions}>
              <button type="button" onClick={onClose} className={glass.dialogPrimaryBtn}>{t('feedback.close')}</button>
            </div>
          </>
        ) : (
          <>
            <div className={css.fields}>
              <fieldset className={css.category} disabled={sending}>
                <legend>{t('feedback.category')}</legend>
                <div className={css.row}>
                  {FEEDBACK_CATEGORIES.map(category => (
                    <label className={css.pill} key={category}>
                      <input type="radio" name={categoryId} value={category}
                        checked={category === form.category} onChange={() => change({ category })} />
                      {t(`feedback.${category}`)}
                    </label>
                  ))}
                </div>
              </fieldset>
              <label className={css.field}>
                {t('feedback.title')}
                <input name="title" required maxLength={FEEDBACK_LIMITS.title} disabled={sending}
                  value={form.title} onChange={event => change({ title: event.target.value })} />
              </label>
              <label className={css.field}>
                {t('feedback.description')}
                <textarea name="description" required rows={4} maxLength={FEEDBACK_LIMITS.description} disabled={sending}
                  value={form.description} onChange={event => change({ description: event.target.value })} />
              </label>
              <label className={css.field}>
                {t('feedback.contact')}
                <input name="contact" maxLength={FEEDBACK_LIMITS.contact} disabled={sending}
                  placeholder={t('feedback.contactPlaceholder')}
                  value={form.contact} onChange={event => change({ contact: event.target.value })} />
              </label>
              <div className={glass.dialogCheckboxCard}>
                <div className={`${css.row} ${css.options}`}>
                  <label className={glass.dialogCheckboxLabel}>
                    <input type="checkbox" checked={form.includeDiagnostics} disabled={sending || !form.diagnostics}
                      onChange={event => change({ includeDiagnostics: event.target.checked })} />
                    {t('feedback.diagnostics')}
                  </label>
                  <button type="button" className={css.link} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                    {t(expanded ? 'feedback.collapse' : 'feedback.preview')}
                  </button>
                </div>
                <p className={css.note}>{t(form.diagnostics ? 'feedback.privacy' : 'feedback.unavailable')}</p>
                {redacted && <p className={css.note} role="status">{t('feedback.redacted')}</p>}
                {expanded && <pre className={css.preview}>{json}</pre>}
              </div>
              {prefs?.feedbackProactiveSuggest && (
                <button type="button" className={css.link} disabled={muting || !prefs.feedbackWritable}
                  onClick={() => void mute()}>{t('feedback.mute')}</button>
              )}
              {muteStatus && <span className={css.note} role="status">{muteStatus}</span>}
            </div>
            {failure && <div className={css.failure} role="alert">{failure}</div>}
            {fallbackStatus && <span className={css.note} role="status">{fallbackStatus}</span>}
            <footer className={css.footer}>
              <div className={css.row}>
                <button type="button" className={css.link} onClick={openGithub}>{t('feedback.github')}</button>
                <button type="button" className={css.link} onClick={save}>{t('feedback.export')}</button>
              </div>
              <div className={glass.dialogActions}>
                <button type="button" className={glass.dialogCancelBtn} disabled={sending} onClick={onClose}>
                  {t('feedback.cancel')}
                </button>
                <button type="button" className={glass.dialogPrimaryBtn} disabled={!valid || sending}
                  onClick={() => void confirm()}>{t(sending ? 'feedback.sending' : 'feedback.confirm')}</button>
              </div>
            </footer>
          </>
        )}
      </div>
    </div>,
    document.body,
  )
}
