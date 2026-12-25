import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Pause, Play, Volume2, VolumeX, X } from 'lucide-react'
import { MEDIA_PATH, mediaMime, validMediaRef, type MediaRef } from '@apsis-ai/core-infra/media'
import type { ShellTranslate } from '../i18n.js'
import css from './MediaAttachment.module.css'

const playing = new WeakMap<Document, HTMLMediaElement>()

function time(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '–:––'
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
}

function size(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2
    ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

interface Props {
  name: string
  bytes: number
  src: string
  t: ShellTranslate
}

/** Mount a fresh player when a virtual row or a version switch changes its attachment. */
export function MediaAttachment(props: Props) {
  return <Player key={props.src} {...props} />
}

function Player({ name, bytes, src, t }: Props) {
  const video = mediaMime(name)?.startsWith('video/')
  const audioRef = useRef<HTMLAudioElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const playButton = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const [active, setActive] = useState(false)
  const [muted, setMuted] = useState(false)
  const [position, setPosition] = useState(0)
  const [duration, setDuration] = useState(NaN)
  const [expanded, setExpanded] = useState(false)
  const [failed, setFailed] = useState(false)
  const close = () => {
    videoRef.current?.pause()
    setExpanded(false)
    requestAnimationFrame(() => playButton.current?.focus())
  }
  useEffect(() => {
    if (!expanded || failed) return
    closeButton.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.fullscreenElement) return
      event.stopImmediatePropagation()
      event.preventDefault()
      close()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [expanded, failed])
  useEffect(() => {
    const element = audioRef.current ?? videoRef.current
    return () => {
      if (!element) return
      if (playing.get(element.ownerDocument) === element) playing.delete(element.ownerDocument)
      if (!element.paused) element.pause()
    }
  }, [failed])
  const events = {
    onError: () => setFailed(true),
    onDurationChange: () => setDuration((audioRef.current ?? videoRef.current)?.duration ?? NaN),
    onLoadedMetadata: () => setDuration((audioRef.current ?? videoRef.current)?.duration ?? NaN),
    onPlay: () => {
      const element = audioRef.current ?? videoRef.current
      if (!element) return
      const other = playing.get(element.ownerDocument)
      if (other && other !== element) other.pause()
      playing.set(element.ownerDocument, element)
      setActive(true)
    },
    onPause: () => setActive(false),
    onEnded: () => setActive(false),
  }
  const toggle = () => {
    const element = audioRef.current ?? videoRef.current
    if (!element) return
    if (video) setExpanded(true)
    if (active) element.pause()
    else void element.play()?.catch((err: Error) => {
      if (err.name !== 'AbortError' && err.name !== 'NotAllowedError') setFailed(true)
    })
  }
  return (
    <span className={css.card} role="group" aria-label={t(video ? 'media.video' : 'media.audio')}>
      <span className={css.fileInfo}>
        <span className={css.name} title={name}>{name}</span>
        <span>{size(bytes)}</span>
      </span>
      {failed ? (
        <span className={css.failure} role="status">
          {t('media.failed')} <a href={src} download={name}>{t('media.download')}</a>
        </span>
      ) : video ? (
        <span className={css.frame}>
          <video ref={videoRef} src={src + '#t=0.001'} {...events} preload="metadata" playsInline
            aria-label={t('media.video')} controls={expanded} />
          {expanded ? (
            <button type="button" ref={closeButton} className={css.close} onClick={close} aria-label={t('media.close')}>
              <X size={16} />
            </button>
          ) : (
            <>
              <button ref={playButton} type="button" className={css.playVideo} onClick={toggle} aria-label={t('media.playVideo')}>
                <Play size={16} fill="currentColor" />
              </button>
              <span className={css.badge}>{time(duration)}</span>
            </>
          )}
        </span>
      ) : (
        <span className={css.track}>
          <audio ref={audioRef} src={src} preload="metadata" {...events} muted={muted}
            onTimeUpdate={e => setPosition(e.currentTarget.currentTime)} />
          <button type="button" onClick={toggle} aria-label={t(active ? 'media.pause' : 'media.play')}>
            {active ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
          </button>
          <input type="range" aria-label={t('media.seek')} aria-valuetext={time(position)}
            min={0} max={Number.isFinite(duration) ? duration : 0} step="0.1" value={position}
            disabled={!Number.isFinite(duration)} onChange={e => {
              const value = e.currentTarget.valueAsNumber
              if (audioRef.current) audioRef.current.currentTime = value
              setPosition(value)
            }} />
          <span className={css.clock}>{time(position)} / {time(duration)}</span>
          <button type="button" onClick={() => setMuted(v => !v)} aria-label={t(muted ? 'media.unmute' : 'media.mute')}>
            {muted ? <VolumeX size={16} /> : <Volume2 size={16} />}
          </button>
        </span>
      )}
    </span>
  )
}

/** UserContent is a singleton DSH factory. Augment only its matching file cards in the current row. */
export function SingleMedia({ sessionId, content, host, t }: {
  sessionId: string; content: readonly unknown[]; host: HTMLElement; t: ShellTranslate
}) {
  const [targets, setTargets] = useState<{ ref: MediaRef; target: HTMLElement }[]>([])
  useLayoutEffect(() => {
    const stack = host.parentElement
    if (!stack) return
    const files = content.flatMap(value => {
      const block = value as { type?: string; attachment?: MediaRef }
      return block?.type === 'file' && block.attachment ? [block.attachment] : []
    })
    if (!files.some(validMediaRef)) { setTargets([]); return }
    let mounted: { ref: MediaRef; target: HTMLElement; original: HTMLElement }[] = []
    const restore = () => {
      for (const { target, original } of mounted) {
        target.remove()
        original.removeAttribute('data-apsis-media-original')
      }
      mounted = []
    }
    const sync = () => {
      const cards = Array.from(stack.querySelectorAll<HTMLElement>('[data-message-attachments] > span[title]'))
      const matches: { original: HTMLElement; ref: MediaRef }[] = []
      let cursor = 0
      for (const ref of files) {
        if (!validMediaRef(ref)) continue
        while (cursor < cards.length && cards[cursor]!.title !== ref.name) cursor += 1
        const original = cards[cursor]
        if (original) {
          matches.push({ original, ref })
          cursor += 1
        }
      }
      if (matches.length === mounted.length && matches.every((v, i) =>
        mounted[i]?.original === v.original && mounted[i]?.target.isConnected)) return
      restore()
      mounted = matches.map(({ original, ref }) => {
        const target = document.createElement('span')
        target.className = css.portal!
        original.setAttribute('data-apsis-media-original', '')
        original.after(target)
        return { ref, original, target }
      })
      setTargets(mounted)
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(stack, { childList: true, subtree: true })
    return () => { observer.disconnect(); restore() }
  }, [host, content, sessionId])
  return targets.map(({ ref, target }, i): ReactNode => createPortal(
    <MediaAttachment name={ref.name} bytes={ref.bytes} t={t}
      src={MEDIA_PATH + '?' + new URLSearchParams({ sessionId, attachmentId: ref.attachmentId })} />,
    target, ref.attachmentId + i,
  ))
}
