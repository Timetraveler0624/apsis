/**
 * Standalone per-preset tool plugin (`@apsis-ai/browser/tools`).
 *
 * Mounted ONLY in `presets/apsis-task.patch.yml` (NOT `apsis-chat.patch.yml`).
 * Loose coupling guarantee: top-level `inject` requires ONLY `['tools']`;
 * `apsisBrowser` is injected dynamically via `ctx.inject(['apsisBrowser'], ...)`,
 * so disabling or removing `apsis-browser` leaves `apsis-task` 100% healthy with 0 browser tools.
 */

import { readFile } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { sanitizeCdpErrorMessage } from './security.js'
import type {
  BrowserServiceApi,
  BrowserToolAction,
  BrowserToolExecutionContext,
  BrowserToolInput,
  BrowserToolResult,
} from './types.js'

export const name = 'apsis-browser-tools'
export const inject = ['tools'] as const

export const BROWSER_TOOL_ACTIONS = [
  'open',
  'snapshot',
  'read',
  'click',
  'type',
  'press',
  'scroll',
  'wait',
  'tabs',
  'screenshot',
  'eval',
  'upload',
  'downloads',
  'console',
  'network',
  'handoff',
  'close',
] as const satisfies readonly BrowserToolAction[]

const VALID_ACTIONS = new Set<string>(BROWSER_TOOL_ACTIONS)

interface OptionalWorkingDirectoryService {
  get?(session: unknown): string | undefined
}

interface OptionalFsService {
  resolve?(path: string, options: { cwd: string; signal?: AbortSignal }): Promise<{ readonly displayPath?: string }>
  stat?(target: unknown, signal?: AbortSignal): Promise<{ readonly type?: string } | undefined>
  readByteRange?(target: unknown, range: { offset: number; length: number }, signal?: AbortSignal): Promise<unknown>
  processPath?(target: unknown): string
}

type StoredImageAttachmentRef = {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly originalDimensions?: { readonly width: number; readonly height: number }
}

interface OptionalAttachmentsService {
  saveImages?(
    inputs: readonly { readonly data: Uint8Array; readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp'; readonly name?: string }[],
  ): Promise<readonly StoredImageAttachmentRef[]>
}

interface OptionalLlmService {
  resolveModelInfo?(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ readonly inputModalities?: readonly string[] } | undefined>
}

interface AgentLike {
  readonly id?: string
  readonly options?: { readonly provider?: string; readonly model?: string }
  readonly ctx?: { get?(key: string): unknown }
  readonly session?: {
    readonly id?: string
    readonly header?: { readonly cwd?: string }
    requestHeader?(): { readonly config?: { readonly provider?: string; readonly model?: string } } | undefined
  }
}

function getOptionalService<T>(agent: AgentLike | undefined, ctx: Context | undefined, key: string): T | undefined {
  const fromAgent = agent?.ctx?.get?.(key)
  if (fromAgent !== undefined) return fromAgent as T
  const fromCtx = (ctx as unknown as { get?(k: string): unknown } | undefined)?.get?.(key)
  return fromCtx as T | undefined
}

function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function buildExecutionContext(
  ctx: Context | undefined,
  exec: { readonly agent?: unknown; readonly signal?: AbortSignal },
): BrowserToolExecutionContext {
  const agent = exec.agent as AgentLike | undefined
  const sessionId =
    typeof agent?.session?.id === 'string' && agent.session.id.trim()
      ? agent.session.id.trim()
      : typeof agent?.id === 'string' && agent.id.trim()
        ? agent.id.trim()
        : undefined

  const wdSvc = getOptionalService<OptionalWorkingDirectoryService>(agent, ctx, 'workingDirectory')
  const sessionHeaderCwd =
    typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd.trim()
      ? agent.session.header.cwd.trim()
      : undefined
  let workingDirectory: string | undefined
  if (wdSvc && agent?.session && typeof wdSvc.get === 'function') {
    try {
      const wd = wdSvc.get(agent.session)
      if (typeof wd === 'string' && wd.trim()) {
        workingDirectory = wd.trim()
      }
    } catch {
      // Fall back to session header cwd below (never process.cwd())
    }
  }
  if (!workingDirectory && sessionHeaderCwd) {
    workingDirectory = sessionHeaderCwd
  }

  let workspaceRoot: string | undefined
  if (sessionHeaderCwd && workingDirectory && isPathInsideOrEqual(workingDirectory, sessionHeaderCwd)) {
    workspaceRoot = sessionHeaderCwd
  } else if (workingDirectory) {
    workspaceRoot = workingDirectory
  }

  const fsSvc = getOptionalService<OptionalFsService>(agent, ctx, 'fs')
  const resolveReadableFile =
    workingDirectory &&
    fsSvc &&
    typeof fsSvc.resolve === 'function' &&
    typeof fsSvc.stat === 'function' &&
    typeof fsSvc.readByteRange === 'function' &&
    typeof fsSvc.processPath === 'function'
      ? async (rawPath: string): Promise<string> => {
          const target = await fsSvc.resolve!(rawPath, { cwd: workingDirectory!, signal: exec.signal })
          const info = await fsSvc.stat!(target, exec.signal)
          if (!info || info.type !== 'file') {
            throw new Error(`Upload file is not a readable regular file: "${rawPath}".`)
          }
          await fsSvc.readByteRange!(target, { offset: 0, length: 1 }, exec.signal)
          return fsSvc.processPath!(target)
        }
      : undefined

  return {
    ...(sessionId ? { sessionId } : {}),
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(workspaceRoot ? { workspaceRoot } : {}),
    ...(resolveReadableFile ? { resolveReadableFile } : {}),
  }
}

async function shouldAttachScreenshotImage(
  agent: AgentLike | undefined,
  ctx: Context | undefined,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const llm = getOptionalService<OptionalLlmService>(agent, ctx, 'llm')
  if (!llm || typeof llm.resolveModelInfo !== 'function') {
    // No LLM capability registry mounted (e.g. standalone unit tests) -> allow attachment if attachments service exists
    return true
  }
  const reqCfg = agent?.session?.requestHeader?.()?.config
  const provider = reqCfg?.provider ?? agent?.options?.provider
  const model = reqCfg?.model ?? agent?.options?.model
  if (!provider || !model) {
    return false
  }
  try {
    const info = await llm.resolveModelInfo(provider, model, signal)
    return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
  } catch {
    return false
  }
}

async function tryStoreScreenshotAttachment(
  result: BrowserToolResult,
  agent: AgentLike | undefined,
  ctx: Context | undefined,
  signal: AbortSignal | undefined,
): Promise<StoredImageAttachmentRef | undefined> {
  if (!result.ok || result.action !== 'screenshot' || !result.screenshotPath) {
    return undefined
  }
  const attachments = getOptionalService<OptionalAttachmentsService>(agent, ctx, 'attachments')
  if (!attachments || typeof attachments.saveImages !== 'function') {
    return undefined
  }
  if (!(await shouldAttachScreenshotImage(agent, ctx, signal))) {
    return undefined
  }
  try {
    const bytes = await readFile(result.screenshotPath)
    const mediaType = result.screenshotMime === 'image/png' ? 'image/png' : 'image/jpeg'
    const refs = await attachments.saveImages([
      {
        data: bytes,
        mediaType,
        name: basename(result.screenshotPath),
      },
    ])
    const ref = refs?.[0]
    if (
      !ref ||
      typeof ref.attachmentId !== 'string' ||
      (ref.mediaType !== 'image/png' && ref.mediaType !== 'image/jpeg' && ref.mediaType !== 'image/webp')
    ) {
      return undefined
    }
    return {
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      bytes: ref.bytes,
      width: ref.width,
      height: ref.height,
      ...(ref.originalDimensions ? { originalDimensions: { ...ref.originalDimensions } } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Create the single ultra-compact `browser` entry tool (description + parameter JSON schema <= 550 chars)
 * to keep idle per-turn prompt token tax negligible.
 */
export function createBrowserToolDefinition(service: BrowserServiceApi, ctx?: Context) {
  return defineTool({
    name: 'browser',
    description: 'Lazy CDP browser. Never fills passwords (use handoff).',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: BROWSER_TOOL_ACTIONS,
      },
      params: {
        type: 'object',
        additionalProperties: true,
        description:
          'url,ref,selector,text,clear,key,direction,amount,ms,tabOp,tabId,script,files,offset,maxChars,fullPage,reason',
      },
    },
    output: {
      schema: {
        oneOf: [
          { type: 'string' },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              text: { type: 'string', required: true },
              image: { type: 'json' },
            },
          },
        ],
      },
      render: (_args, value) => {
        if (typeof value === 'string') {
          return [{ type: 'text', text: value }]
        }
        const obj = value as { readonly text: string; readonly image?: StoredImageAttachmentRef }
        const blocks: Array<
          | { type: 'text'; text: string }
          | { type: 'image'; attachment: StoredImageAttachmentRef }
        > = [{ type: 'text', text: obj.text }]
        if (obj.image) {
          blocks.push({ type: 'image', attachment: obj.image })
        }
        return blocks as never
      },
    },
    async execute(args, exec) {
      const action = typeof args.action === 'string' ? args.action.trim() : ''
      if (!VALID_ACTIONS.has(action)) {
        throw new ToolArgsError([`Unsupported browser action "${action}".`])
      }

      // Accept both nested `params: { ... }` and flat top-level fields gracefully
      const topLevel = args as Record<string, unknown>
      const nested =
        args.params && typeof args.params === 'object' && !Array.isArray(args.params)
          ? (args.params as Record<string, unknown>)
          : {}
      const merged: Record<string, unknown> = {
        ...topLevel,
        ...nested,
        action,
      }
      delete merged.params

      const execContext = buildExecutionContext(ctx, exec)
      let result: BrowserToolResult
      try {
        result = await service.executeToolAction(
          merged as unknown as BrowserToolInput,
          exec.signal,
          execContext,
        )
      } catch (err) {
        const safeErr = sanitizeCdpErrorMessage(err)
        result = {
          ok: false,
          action: action as BrowserToolAction,
          url: '',
          title: '',
          tabCount: 0,
          mode: 'headless',
          summary: safeErr,
          error: safeErr,
        }
      }
      if (!result.ok) {
        const safeErr = result.error ? sanitizeCdpErrorMessage(result.error) : result.error
        const safeSummary = result.summary ? sanitizeCdpErrorMessage(result.summary) : result.summary
        if (safeErr !== result.error || safeSummary !== result.summary) {
          result = {
            ...result,
            ...(safeErr !== undefined ? { error: safeErr } : {}),
            summary: safeSummary,
          }
        }
      }
      const jsonText = JSON.stringify(result)

      if (action === 'screenshot' && result.ok && result.screenshotPath) {
        const attachment = await tryStoreScreenshotAttachment(
          result,
          exec.agent as AgentLike | undefined,
          ctx,
          exec.signal,
        )
        if (attachment) {
          return { text: jsonText, image: attachment }
        }
      }

      return jsonText
    },
  })
}

export function apply(ctx: Context): void {
  ctx.inject(['apsisBrowser' as never], child => {
    const service = (child as unknown as { apsisBrowser?: BrowserServiceApi }).apsisBrowser
    if (!service) return
    // DSH 0.3.0 removed `tools.register(def, { when })`. `apsisBrowser.enabled` is a global
    // (not per-agent) switch whose `loader/volatile-update` event fires only on the `apsis-browser`
    // plugin fiber, so we subscribe directly to the service's lightweight enabled-state channel
    // (without triggering `subscribeStream` screencast capture) to dynamically register/dispose.
    const readEnabled = (): boolean => {
      if (typeof service.getSnapshot !== 'function') return true
      try {
        return Boolean(service.getSnapshot().enabled)
      } catch {
        return false
      }
    }
    child.effect(() => {
      let dispose: (() => void) | undefined
      let active = true
      const sync = (enabled: boolean = readEnabled()): void => {
        if (!active) return
        if (enabled) {
          if (!dispose) {
            const handle = child.tools.register(createBrowserToolDefinition(service, child))
            dispose = typeof handle === 'function' ? handle : () => {}
          }
        } else if (dispose) {
          const current = dispose
          dispose = undefined
          current()
        }
      }
      const offEnabled =
        typeof service.subscribeEnabled === 'function'
          ? service.subscribeEnabled(enabled => sync(enabled))
          : undefined
      try {
        sync()
      } catch (err) {
        active = false
        if (typeof offEnabled === 'function') {
          try {
            offEnabled()
          } catch {
            // Ignore unsubscribe failures while rolling back failed initial registration
          }
        }
        throw err
      }
      return () => {
        active = false
        if (typeof offEnabled === 'function') offEnabled()
        if (dispose) {
          const current = dispose
          dispose = undefined
          current()
        }
      }
    })
  })
}

export default {
  name,
  inject,
  apply,
}
