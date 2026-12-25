import { FEEDBACK_SUBMIT_PATH, type FeedbackReport } from '@apsis-ai/core-infra/feedback-shared'
import type { ShellTranslate } from '../i18n.js'

export function githubIssue(report: FeedbackReport): { url: string; shortened: boolean } {
  const base = new URL('https://github.com/Timetraveler0624/apsis/issues/new')
  base.searchParams.set('title', report.title)
  // Contact details belong to the private submission only. Keep the diagnostics block intact.
  const diagnostics = report.includeDiagnostics && report.diagnostics
    ? '\n\n```json\n' + JSON.stringify(report.diagnostics, null, 2) + '\n```'
    : ''
  const make = (body: string, suffix: string): string => {
    base.searchParams.set('body', body + suffix)
    return base.href
  }
  const full = make(report.description, diagnostics)
  if (full.length <= 6000) return { url: full, shortened: false }
  const suffix = make('…', diagnostics).length <= 6000 ? diagnostics : ''
  const chars = Array.from(report.description)
  let min = 0
  let max = chars.length
  while (min < max) {
    const mid = Math.ceil((min + max) / 2)
    if (make(chars.slice(0, mid).join('') + '…', suffix).length <= 6000) min = mid
    else max = mid - 1
  }
  return { url: make(chars.slice(0, min).join('') + '…', suffix), shortened: true }
}

export function downloadReport(json: string): void {
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json;charset=utf-8' }))
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = 'apsis-feedback.json'
    link.click()
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export async function submitReport(report: FeedbackReport, signal: AbortSignal, t: ShellTranslate): Promise<string> {
  const res = await fetch(FEEDBACK_SUBMIT_PATH, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(report), signal,
  }).catch(() => null)
  if (!res) throw new Error(t('feedback.offline'))
  const body = await res.json().catch(() => null)
  if (!res.ok || body?.ok !== true) {
    if (res.status === 401 || res.status === 403) throw new Error(t('feedback.auth'))
    if (res.status === 504) throw new Error(t('feedback.timeout'))
    if (res.status === 400 || res.status === 413) throw new Error(t('feedback.invalid'))
    const status = Number.isInteger(body?.status) ? body.status : res.status
    throw new Error(res.ok ? t('feedback.offline') : t('feedback.service', { status }))
  }
  return t('feedback.success') + (Number.isSafeInteger(body.issueNumber)
    ? t('feedback.issue', { number: body.issueNumber }) : '')
}
