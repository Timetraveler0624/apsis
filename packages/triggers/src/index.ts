import type { ApsisFieldUiMeta } from '@apsis-ai/core-infra'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import { createApsisTriggersService, type ApsisTriggersService } from './service.js'
import type {
  ApsisTriggerStatelessAnchorMessageSource,
  ApsisTriggerWakeMessageSource,
  TriggerRunResultPluginRecord,
  TriggerWakePluginRecord,
} from './types.js'

export * from './channels.js'
export * from './cron-schedule.js'
export * from './file-watcher.js'
export * from './i18n.js'
export * from './policy.js'
export * from './probe-runner.js'
export * from './service.js'
export * from './sse-bridge.js'
export * from './store.js'
export * from './tools.js'
export * from './types.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'apsis:trigger-wake': ApsisTriggerWakeMessageSource
    'apsis:trigger-stateless-anchor': ApsisTriggerStatelessAnchorMessageSource
  }
}

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:apsis-triggers/wake': TriggerWakePluginRecord
    'plugin:apsis-triggers/run-result': TriggerRunResultPluginRecord
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisTriggers: ApsisTriggersService
  }
}

function uiMeta(meta: ApsisFieldUiMeta): ApsisFieldUiMeta {
  return meta
}

function readVolatile<T>(field: Volatile<T> | T | undefined, fallback: T): T {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    const val = (field as { get(): unknown }).get()
    return val === undefined ? fallback : (val as T)
  }
  return field === undefined ? fallback : (field as T)
}

export const Config = z.object({
  storageDir: z.string().hidden(),
  globalPaused: z
    .boolean()
    .default(false)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'triggers',
        order: 10,
        i18nKey: 'apsis.triggers.fields.globalPaused',
      }),
    ),
  maxConcurrency: z
    .number()
    .min(1)
    .max(16)
    .default(3)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'triggers',
        order: 20,
        i18nKey: 'apsis.triggers.fields.maxConcurrency',
      }),
    ),
  defaultProbeTimeoutMs: z
    .number()
    .min(1000)
    .max(120_000)
    .default(15_000)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'triggers',
        order: 30,
        advanced: true,
        i18nKey: 'apsis.triggers.fields.defaultProbeTimeoutMs',
      }),
    ),
  defaultFileDebounceMs: z
    .number()
    .min(100)
    .max(60_000)
    .default(1_500)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'triggers',
        order: 40,
        advanced: true,
        i18nKey: 'apsis.triggers.fields.defaultFileDebounceMs',
      }),
    ),
})

export interface Config {
  storageDir?: string
  globalPaused?: Volatile<boolean> | boolean
  maxConcurrency?: Volatile<number> | number
  defaultProbeTimeoutMs?: Volatile<number> | number
  defaultFileDebounceMs?: Volatile<number> | number
}

export const name = 'apsis-triggers'

export function apply(ctx: Context, config: Config = {}): void {
  // Opt out of raw auto-form generation because Apsis Settings mounts a dedicated Triggers panel
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const service = createApsisTriggersService({
    ctx,
    ...(config.storageDir ? { storageDir: config.storageDir } : {}),
    defaultGlobalPaused: readVolatile(config.globalPaused, false),
    defaultMaxConcurrency: readVolatile(config.maxConcurrency, 3),
    defaultProbeTimeoutMs: readVolatile(config.defaultProbeTimeoutMs, 15_000),
    defaultFileDebounceMs: readVolatile(config.defaultFileDebounceMs, 1_500),
  })

  ctx.provide('apsisTriggers', service)
  ctx.effect(() => () => {
    service.dispose()
  })
}

export default { name, Config, apply }
