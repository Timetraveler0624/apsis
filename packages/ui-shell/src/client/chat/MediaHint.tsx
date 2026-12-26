import {
  MEDIA_HEADER_BYTES, MEDIA_LIMIT,
  mediaCandidate, sniffMedia,
} from '@apsis-ai/core-infra/media'
import type { ShellTranslate } from '../i18n.js'
import css from './MediaAttachment.module.css'

export type MediaError = 'media.tooLarge' | 'media.unsupported'

export async function checkMedia(file: Blob & { name: string }): Promise<MediaError | undefined> {
  if (file.size > MEDIA_LIMIT) return 'media.tooLarge'
  if (!mediaCandidate(file.name, file.type)) return
  try {
    const head = new Uint8Array(await file.slice(0, MEDIA_HEADER_BYTES).arrayBuffer())
    if (sniffMedia(file.name, head)) return
  } catch { /* Treat unreadable headers like mismatched formats. */ }
  return 'media.unsupported'
}

interface HintProps {
  t: ShellTranslate
  error?: MediaError
}

export function MediaHint({ t, error }: HintProps) {
  return error ? <span className={css.hint} role="status">{t(error)}</span> : null
}
