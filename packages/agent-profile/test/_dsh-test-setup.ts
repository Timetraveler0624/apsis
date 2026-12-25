import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'

const pkgReq = createRequire(import.meta.url)
const testkitReq = createRequire(pkgReq.resolve('@deepseek-ai/dsh-agent-loop-testkit/package.json'))
const SessionProjectionRegistry = (
  (await import(pathToFileURL(testkitReq.resolve('@deepseek-ai/dsh-session-projection')).href)) as {
    default: Parameters<Context['plugin']>[0]
  }
).default

/**
 * Mount DSH 0.3.0 prerequisite services (`MemorySessionDataService` + `SessionProjectionRegistry`)
 * required by `SystemPrompt` (`static inject = ['sessionProjections']`) and downstream `ToolsService`.
 */
export async function mountSystemPromptDeps(ctx: Context): Promise<void> {
  if ((ctx as unknown as { get?(k: string): unknown }).get?.('sessionData') === undefined) {
    await ctx.plugin(MemorySessionDataService)
  }
  if ((ctx as unknown as { get?(k: string): unknown }).get?.('sessionProjections') === undefined) {
    await ctx.plugin(SessionProjectionRegistry)
  }
}
