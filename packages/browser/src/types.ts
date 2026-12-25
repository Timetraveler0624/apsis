/**
 * Shared contract types for `@apsis-ai/browser` (host service, tool layer, and optional client preview tab).
 * Kept 100% standalone with zero hard coupling to `@apsis-ai/ui-shell` or `@apsis-ai/core-infra`.
 */

export const BROWSER_LOCALE_NS = 'apsis.browser' as const

export const BROWSER_API_PATHS = {
  snapshot: '/api/apsis/browser/snapshot',
  actions: '/api/apsis/browser/actions',
  stream: '/api/apsis/browser/stream',
  frame: '/api/apsis/browser/frame',
} as const

export interface BrowserPluginConfig {
  readonly enabled: boolean
  readonly defaultHeadless: boolean
  readonly idleTimeoutMinutes: number
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly executablePath: string
  readonly customCdpUrl: string
}

export type BrowserStatus = 'idle' | 'starting' | 'running' | 'paused_for_human' | 'error'
export type BrowserRunMode = 'headless' | 'visible' | 'remote_cdp'

export interface BrowserTabSummary {
  readonly id: string
  readonly title: string
  readonly url: string
  readonly active: boolean
}

export interface BrowserViewport {
  readonly width: number
  readonly height: number
}

export interface BrowserPublicSnapshot {
  readonly status: BrowserStatus
  readonly mode: BrowserRunMode
  readonly enabled: boolean
  readonly activeTabId: string | null
  readonly url: string
  readonly title: string
  readonly viewport: BrowserViewport
  readonly tabs: readonly BrowserTabSummary[]
  readonly pausedForHuman: boolean
  readonly pauseReason: string | null
  readonly idleTimeoutMs: number
  readonly idleExpiresAt: number | null
  readonly customCdpConfigured: boolean
  readonly executableLabel: string | null
  readonly lastFrameSeq: number
  readonly lastActivityAt: number | null
  readonly error: string | null
}

export interface BrowserFrameEvent {
  readonly seq: number
  readonly mime: 'image/jpeg'
  readonly data: string
  readonly width: number
  readonly height: number
  readonly ts: number
}

export type BrowserUiActionRequest =
  | { readonly action: 'popOutVisible' }
  | { readonly action: 'handoff'; readonly reason?: string }
  | { readonly action: 'handback' }
  | { readonly action: 'navigate'; readonly url: string }
  | { readonly action: 'goBack' }
  | { readonly action: 'goForward' }
  | { readonly action: 'reload' }
  | { readonly action: 'selectTab'; readonly tabId: string }
  | { readonly action: 'newTab'; readonly url?: string }
  | { readonly action: 'closeTab'; readonly tabId: string }
  | {
      readonly action: 'clickAt'
      readonly x: number
      readonly y: number
      readonly button?: 'left' | 'right' | 'middle'
      readonly clickCount?: number
    }
  | {
      readonly action: 'drag'
      readonly fromX: number
      readonly fromY: number
      readonly toX: number
      readonly toY: number
    }
  | { readonly action: 'scroll'; readonly x: number; readonly y: number; readonly deltaX: number; readonly deltaY: number }
  | { readonly action: 'typeText'; readonly text: string }
  | { readonly action: 'keyPress'; readonly key: string }
  | { readonly action: 'close' }
  | { readonly action: 'testRemoteCdp'; readonly cdpUrl?: string }

export interface BrowserUiActionResponse {
  readonly ok: boolean
  readonly snapshot?: BrowserPublicSnapshot
  readonly summary?: string
  readonly detail?: Record<string, unknown>
  readonly error?: string
}

export type BrowserToolAction =
  | 'open'
  | 'snapshot'
  | 'read'
  | 'click'
  | 'type'
  | 'press'
  | 'scroll'
  | 'wait'
  | 'tabs'
  | 'screenshot'
  | 'eval'
  | 'upload'
  | 'downloads'
  | 'console'
  | 'network'
  | 'handoff'
  | 'close'

export interface BrowserToolInput {
  readonly action: BrowserToolAction
  readonly url?: string
  readonly ref?: string
  readonly selector?: string
  readonly text?: string
  readonly clear?: boolean
  readonly key?: string
  readonly direction?: 'up' | 'down' | 'left' | 'right'
  readonly amount?: number
  readonly ms?: number
  readonly tabOp?: 'list' | 'new' | 'select' | 'close'
  readonly tabId?: string
  readonly script?: string
  readonly files?: readonly string[]
  readonly offset?: number
  readonly maxChars?: number
  readonly fullPage?: boolean
  readonly reason?: string
}

export interface BrowserConsoleEntry {
  readonly level: string
  readonly text: string
  readonly ts: number
}

export interface BrowserNetworkEntry {
  readonly url: string
  readonly method: string
  readonly status?: number
  readonly resourceType?: string
  readonly failed?: boolean
  readonly errorText?: string
  readonly ts: number
}

export interface BrowserDownloadEntry {
  readonly guid: string
  readonly suggestedFilename: string
  readonly path: string
  readonly state: 'inProgress' | 'completed' | 'canceled'
  readonly url: string
  readonly ts: number
}

export interface BrowserSnapshotElement {
  readonly ref: string
  readonly tag: string
  readonly role: string
  readonly name: string
  readonly value?: string
  readonly type?: string
  readonly href?: string
  readonly passwordProtected?: boolean
  readonly disabled?: boolean
}

export interface BrowserToolResult {
  readonly ok: boolean
  readonly action: BrowserToolAction
  readonly url: string
  readonly title: string
  readonly tabCount: number
  readonly mode: BrowserRunMode
  readonly pausedForHuman?: boolean
  readonly handoffDelta?: string
  readonly summary: string
  readonly elements?: readonly BrowserSnapshotElement[]
  readonly content?: string
  readonly totalChars?: number
  readonly nextOffset?: number | null
  readonly tabs?: readonly BrowserTabSummary[]
  readonly screenshotBase64?: string
  readonly screenshotPath?: string
  readonly screenshotMime?: 'image/jpeg' | 'image/png'
  readonly screenshotBytes?: number
  readonly evalResult?: unknown
  readonly console?: readonly BrowserConsoleEntry[]
  readonly network?: readonly BrowserNetworkEntry[]
  readonly downloads?: readonly BrowserDownloadEntry[]
  readonly error?: string
}

export interface BrowserToolExecutionContext {
  readonly sessionId?: string
  readonly workingDirectory?: string
  readonly workspaceRoot?: string
  readonly resolveReadableFile?: (rawPath: string) => Promise<string>
}

export interface BrowserServiceApi {
  getSnapshot(): BrowserPublicSnapshot
  getLatestFrame(): { readonly data: Buffer; readonly seq: number; readonly mime: 'image/jpeg' } | null
  executeToolAction(
    input: BrowserToolInput,
    signal?: AbortSignal,
    execContext?: BrowserToolExecutionContext,
  ): Promise<BrowserToolResult>
  executeUiAction(req: BrowserUiActionRequest): Promise<BrowserUiActionResponse>
  subscribeStream(listener: (event: { readonly type: 'snapshot'; readonly data: BrowserPublicSnapshot } | { readonly type: 'frame'; readonly data: BrowserFrameEvent }) => void): () => void
  /** Subscribe to lightweight `enabled` config changes without starting screencast capture. */
  subscribeEnabled(listener: (enabled: boolean) => void): () => void
  testRemoteCdp(cdpUrl?: string): Promise<{ readonly ok: boolean; readonly browser?: string; readonly protocolVersion?: string; readonly targetsCount?: number; readonly error?: string }>
  closeBrowser(reason?: string): Promise<void>
}
