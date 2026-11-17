import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'

export interface ApsisRuntimeInfo {
  readonly version: string
  readonly profileName: string
  readonly startedAt: number
}

export interface ApsisRuntime {
  readonly info: ApsisRuntimeInfo
  readonly isDisposed: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisRuntime: ApsisRuntime
  }
}

export interface Config {
  version: string
}

export const Config: z<Config> = z.object({
  version: z.string().default('0.1.0'),
})

export const name = 'apsis-runtime'

export function apply(ctx: Context, config: Config): void {
  const profileCtx = (ctx as unknown as { get(key: string): { name?: string } | undefined }).get('profileContext')
  let disposed = false

  const info: ApsisRuntimeInfo = Object.freeze({
    version: config.version,
    profileName: profileCtx?.name ?? 'apsis',
    startedAt: Date.now(),
  })

  const service: ApsisRuntime = {
    info,
    get isDisposed(): boolean {
      return disposed
    },
  }

  ctx.provide('apsisRuntime', service)
  ctx.effect(() => () => {
    disposed = true
  })
}

export default {
  name,
  Config,
  apply,
}
