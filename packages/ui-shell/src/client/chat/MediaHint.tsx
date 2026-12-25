import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  MEDIA_CAPABILITIES_PATH, MEDIA_HEADER_BYTES, MEDIA_INLINE_LIMIT, MEDIA_LIMIT, NO_MEDIA,
  mediaCandidate, mediaMime, sniffMedia, supportsMedia, type MediaCapabilities,
} from '@apsis-ai/core-infra/media'
import type { ShellTranslate } from '../i18n.js'
import type { PrismModelDirectoryLike } from '../prism/ApsisModelEffortPicker.js'
import css from './MediaAttachment.module.css'

interface Draft { name: string; sizeBytes: number }
type ModelRoute = { provider: string; model: string }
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

export function hintKey(files: readonly Draft[], routes: readonly MediaCapabilities[], group: boolean) {
  for (const file of files) {
    if (!mediaMime(file.name)) continue
    if (routes.some(route => !supportsMedia(route, file.name))) return group ? 'media.mixed' : 'media.single'
    if (file.sizeBytes > MEDIA_INLINE_LIMIT && routes.some(route => !route.supportsLargeFileApi)) return 'media.large'
  }
  return undefined
}

interface HintProps {
  files: readonly Draft[]
  t: ShellTranslate
  sessionId?: string
  members?: readonly { primaryModel?: ModelRoute }[]
  directory?: PrismModelDirectoryLike
  error?: MediaError
}

export function MediaHint({ files, t, sessionId, members, directory, error }: HintProps) {
  const selected = useSyncExternalStore(
    fn => directory?.store.subscribe(fn) ?? (() => {}),
    () => directory?.store.getSnapshot().current ?? null,
    () => null,
  )
  const [caps, setCaps] = useState<readonly MediaCapabilities[]>([])
  const routes = members ? members.map(m => m.primaryModel) : [selected]
  const queries = files.some(f => mediaMime(f.name)) ? [...new Set(routes.map(route =>
    new URLSearchParams(route ? { provider: route.provider, model: route.model }
      : sessionId && !members ? { sessionId } : {}).toString(),
  ))] : []
  const key = JSON.stringify(queries)
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    setCaps([])
    if (queries.length) {
      void Promise.all(queries.map(async query => {
        try {
          const res = await fetch(MEDIA_CAPABILITIES_PATH + '?' + query, { signal, credentials: 'same-origin' })
          if (res.ok) return await res.json() as MediaCapabilities
        } catch { /* A missing capability service must never block sending. */ }
        return NO_MEDIA
      })).then(values => { if (!signal.aborted) setCaps(values) })
    }
    return () => controller.abort()
  }, [key])
  const message = error ?? hintKey(files, caps, !!members)
  return message ? <span className={css.hint} role="status">{t(message)}</span> : null
}
