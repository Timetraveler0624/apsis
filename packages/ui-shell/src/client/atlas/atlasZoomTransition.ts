import type { AtlasWindowGeometry } from './atlasTypes.js'
import { clamp } from './atlasMath.js'

export interface AtlasZoomRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface AtlasFocusTransitionHint {
  readonly sourceRect?: AtlasZoomRect
  readonly backdropDataUrl?: string | null
  readonly title?: string
  readonly accentColor?: string
}

export interface AtlasSpatialTransitionState {
  readonly seq: number
  readonly direction: 'expand' | 'shrink'
  readonly sessionId: string
  readonly isGroup: boolean
  readonly sourceRect: AtlasZoomRect
  readonly targetRect: AtlasZoomRect
  readonly backdropDataUrl?: string | null
  readonly title?: string
  readonly accentColor?: string
}

export interface AtlasFlipTransform {
  readonly translateX: number
  readonly translateY: number
  readonly scaleX: number
  readonly scaleY: number
}

/**
 * Pure FLIP transform calculator mapping an element from `toRect` back onto `fromRect`
 * around center origin (`transform-origin: center center`) for GPU-composited spatial zooms.
 */
export function computeAtlasFlipTransform(
  fromRect: AtlasZoomRect,
  toRect: AtlasZoomRect,
): AtlasFlipTransform {
  const safeToW = Math.max(1, toRect.width)
  const safeToH = Math.max(1, toRect.height)
  const safeFromW = Math.max(1, fromRect.width)
  const safeFromH = Math.max(1, fromRect.height)

  const fromCx = fromRect.left + safeFromW * 0.5
  const fromCy = fromRect.top + safeFromH * 0.5
  const toCx = toRect.left + safeToW * 0.5
  const toCy = toRect.top + safeToH * 0.5

  return {
    translateX: Math.round((fromCx - toCx) * 100) / 100,
    translateY: Math.round((fromCy - toCy) * 100) / 100,
    scaleX: clamp(safeFromW / safeToW, 0.08, 12),
    scaleY: clamp(safeFromH / safeToH, 0.08, 12),
  }
}

export function formatAtlasFlipCssTransform(flip: AtlasFlipTransform): string {
  return `translate3d(${flip.translateX}px, ${flip.translateY}px, 0) scale(${flip.scaleX.toFixed(4)}, ${flip.scaleY.toFixed(4)})`
}

/**
 * Converts a stage-relative Atlas floating window geometry into a viewport-aligned rect.
 */
export function atlasWindowGeometryToZoomRect(
  geom: Pick<AtlasWindowGeometry, 'x' | 'y' | 'w' | 'h'>,
  stageOffset: { readonly left: number; readonly top: number } = { left: 0, top: 0 },
): AtlasZoomRect {
  return {
    left: Math.round(stageOffset.left + geom.x),
    top: Math.round(stageOffset.top + geom.y),
    width: Math.max(1, Math.round(geom.w)),
    height: Math.max(1, Math.round(geom.h)),
  }
}

export interface MinimizeToAtlasRequest {
  readonly sessionId: string
  readonly isGroup: boolean
  readonly title?: string
  readonly accentColor?: string
}

export interface AtlasMinimizeBridge {
  readonly requestMinimize: (req: MinimizeToAtlasRequest) => void
  readonly subscribe: (listener: (req: MinimizeToAtlasRequest) => void) => () => void
  readonly hasListeners: () => boolean
}

/**
 * Lightweight, cycle-free pub/sub bridge allowing top-right minimize-to-Atlas buttons in
 * fullscreen single-chat headers (`HeaderWidgets`) and Lounge headers (`LoungeHeader`) to
 * trigger the shell's FLIP shrink transition back into 3D Star Atlas.
 */
export function createAtlasMinimizeBridge(): AtlasMinimizeBridge {
  const listeners = new Set<(req: MinimizeToAtlasRequest) => void>()
  return {
    requestMinimize(req: MinimizeToAtlasRequest): void {
      for (const listener of [...listeners]) {
        listener(req)
      }
    },
    subscribe(listener: (req: MinimizeToAtlasRequest) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    hasListeners: () => listeners.size > 0,
  }
}
