const ARTIFACT_SAVE_ENDPOINT_PATH = '/api/apsis/ui-shell/artifacts/save'

export function resolveArtifactSaveUrl(baseUri?: string): string {
  const effectiveBase =
    baseUri ??
    (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI
      ? document.baseURI
      : typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : 'http://127.0.0.1/')
  try {
    return new URL(ARTIFACT_SAVE_ENDPOINT_PATH, effectiveBase).toString()
  } catch {
    return ARTIFACT_SAVE_ENDPOINT_PATH
  }
}

export function triggerBlobDownload(filename: string, blob: Blob): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return
  }
  const objectUrl = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = objectUrl
    anchor.download = filename
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(objectUrl)
      } catch {
        // Ignore cleanup errors.
      }
    }, 1000)
  }
}

export function sanitizeDownloadFilename(raw: string, fallbackExt: string): string {
  const leaf = raw.replace(/\\/g, '/').split('/').pop() ?? raw
  const cleaned = leaf.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
  if (!cleaned) return `artifact.${fallbackExt}`
  if (cleaned.includes('.')) return cleaned
  return `${cleaned}.${fallbackExt}`
}

export function exportSvgDownload(svgMarkup: string, nameHint: string): void {
  const file = sanitizeDownloadFilename(nameHint.replace(/\.(?:mmd|mermaid|svg)$/i, '') + '.svg', 'svg')
  const normalized = svgMarkup.includes('xmlns=')
    ? svgMarkup
    : svgMarkup.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  triggerBlobDownload(file, new Blob([normalized], { type: 'image/svg+xml;charset=utf-8' }))
}

export function exportHtmlDownload(htmlDoc: string, nameHint: string): void {
  const file = sanitizeDownloadFilename(nameHint.replace(/\.[^.]+$/, '') + '.html', 'html')
  triggerBlobDownload(file, new Blob([htmlDoc], { type: 'text/html;charset=utf-8' }))
}

export function parseSvgDimensions(svgMarkup: string): { readonly width: number; readonly height: number } {
  const viewBoxMatch = /viewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(
    svgMarkup,
  )
  if (viewBoxMatch) {
    const w = Number.parseFloat(viewBoxMatch[1] ?? '')
    const h = Number.parseFloat(viewBoxMatch[2] ?? '')
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: Math.ceil(w), height: Math.ceil(h) }
    }
  }
  const widthMatch = /\bwidth\s*=\s*["']\s*([\d.]+)/i.exec(svgMarkup)
  const heightMatch = /\bheight\s*=\s*["']\s*([\d.]+)/i.exec(svgMarkup)
  const w = Number.parseFloat(widthMatch?.[1] ?? '')
  const h = Number.parseFloat(heightMatch?.[1] ?? '')
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: Math.ceil(w), height: Math.ceil(h) }
  }
  return { width: 960, height: 640 }
}

export interface ExportPngOptions {
  /** Optional opaque backdrop fill applied behind transparent SVGs so dark-mode diagrams stay legible in light apps. */
  readonly backgroundColor?: string
}

/** Rasterize an SVG markup string to a crisp PNG Blob and trigger download. */
export async function exportSvgAsPngDownload(
  svgMarkup: string,
  nameHint: string,
  scale = 2,
  options?: ExportPngOptions,
): Promise<void> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new Error('Canvas export is unavailable in this environment')
  }
  const normalized = svgMarkup.includes('xmlns=')
    ? svgMarkup
    : svgMarkup.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  const { width, height } = parseSvgDimensions(normalized)
  const svgBlob = new Blob([normalized], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(svgBlob)

  try {
    const img = await new Promise<HTMLImageElement>((resolveImg, rejectImg) => {
      const image = new Image()
      image.onload = () => resolveImg(image)
      image.onerror = () => rejectImg(new Error('Failed to decode SVG for PNG export'))
      image.src = url
    })

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scale))
    canvas.height = Math.max(1, Math.round(height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas 2D context unavailable')
    ctx.scale(scale, scale)
    if (options?.backgroundColor) {
      ctx.fillStyle = options.backgroundColor
      ctx.fillRect(0, 0, width, height)
    }
    ctx.drawImage(img, 0, 0, width, height)

    const pngBlob = await new Promise<Blob>((resolveBlob, rejectBlob) => {
      canvas.toBlob((blob) => {
        if (blob) resolveBlob(blob)
        else rejectBlob(new Error('Failed to encode PNG blob'))
      }, 'image/png')
    })

    const file = sanitizeDownloadFilename(nameHint.replace(/\.[^.]+$/, '') + '.png', 'png')
    triggerBlobDownload(file, pngBlob)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export type SaveWorkspaceArtifactResult =
  | { readonly status: 'saved'; readonly relativePath: string; readonly bytes: number }
  | { readonly status: 'downloaded'; readonly relativePath: string }
  | { readonly status: 'error'; readonly message: string }

export interface SaveWorkspaceArtifactInput {
  readonly sessionId: string | undefined
  readonly relativePath: string
  readonly content: string
  readonly fetchImpl?: typeof fetch
  readonly baseUri?: string
}

/**
 * Save artifact content to the active session workspace via the authenticated Host endpoint
 * `POST /api/apsis/ui-shell/artifacts/save`. Falls back smoothly to a browser download when
 * the session has no attached workspace (`404` or blank session).
 */
export async function saveArtifactToWorkspaceOrDownload(
  input: SaveWorkspaceArtifactInput,
): Promise<SaveWorkspaceArtifactResult> {
  const trimmedSession = input.sessionId?.trim() ?? ''
  const trimmedPath = input.relativePath.trim()
  if (!trimmedPath) {
    return { status: 'error', message: 'Empty path' }
  }

  const doFallbackDownload = (): SaveWorkspaceArtifactResult => {
    const leaf = sanitizeDownloadFilename(trimmedPath, 'txt')
    triggerBlobDownload(leaf, new Blob([input.content], { type: 'text/plain;charset=utf-8' }))
    return { status: 'downloaded', relativePath: leaf }
  }

  const doFetch = input.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!trimmedSession || !doFetch) {
    return doFallbackDownload()
  }

  try {
    const res = await doFetch(resolveArtifactSaveUrl(input.baseUri), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: trimmedSession,
        relativePath: trimmedPath,
        content: input.content,
      }),
    })

    let json: Record<string, unknown> | null = null
    try {
      json = (await res.json()) as Record<string, unknown>
    } catch {
      json = null
    }

    if (res.ok && json?.ok === true) {
      return {
        status: 'saved',
        relativePath: typeof json.relativePath === 'string' ? json.relativePath : trimmedPath,
        bytes: typeof json.bytes === 'number' ? json.bytes : input.content.length,
      }
    }

    if (res.status === 404 && json?.code === 'APSIS_ARTIFACT_WORKSPACE_NOT_FOUND') {
      return doFallbackDownload()
    }

    const errMsg =
      typeof json?.error === 'string' && json.error.trim().length > 0
        ? json.error.trim()
        : `HTTP ${String(res.status)}`
    return { status: 'error', message: errMsg }
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Network error',
    }
  }
}
