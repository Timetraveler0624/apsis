import { useEffect, useState } from 'react'

function readMediaReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Subscribes to `(prefers-reduced-motion: reduce)` with an optional explicit boolean override.
 * SSR-safe: returns `false` when `window.matchMedia` is unavailable.
 */
export function usePrefersReducedMotion(override?: boolean): boolean {
  const [mediaReduced, setMediaReduced] = useState<boolean>(() =>
    override !== undefined ? override : readMediaReducedMotion(),
  )

  useEffect(() => {
    if (override !== undefined) return
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    setMediaReduced(mq.matches)
    const onChange = (event: MediaQueryListEvent) => {
      setMediaReduced(event.matches)
    }
    mq.addEventListener('change', onChange)
    return () => {
      mq.removeEventListener('change', onChange)
    }
  }, [override])

  return override !== undefined ? override : mediaReduced
}
