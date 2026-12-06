import type { IncomingMessage } from 'node:http'
import type { ApsisFieldUiMeta } from '@apsis-ai/core-infra'
import type { Context, Volatile } from '@deepseek-ai/cordis'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-settings'
import z from '@deepseek-ai/schemastery'
import { BtwServiceImpl, mountBtwWebRoutes, type BtwWebBridgeHandle } from './service.js'
import { BTW_SSE_TOPIC, type ApsisBtwService } from './types.js'

export * from './fork.js'
export * from './i18n.js'
export * from './service.js'
export * from './store.js'
export * from './types.js'
export { en as localeEn, zh as localeZh } from './i18n.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    apsisBtw: ApsisBtwService
  }
}

interface HostConnectionGate {
  requestRejection?(req: IncomingMessage): number | undefined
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
  maxBranchesPerParent: z
    .number()
    .min(1)
    .max(50)
    .default(12)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'btw',
        order: 10,
        i18nKey: 'apsis.btw.fields.maxBranchesPerParent',
      }),
    ),
  streamThrottleMs: z
    .number()
    .min(30)
    .max(1000)
    .default(120)
    .volatile()
    .extra(
      'apsisUi',
      uiMeta({
        group: 'btw',
        order: 20,
        advanced: true,
        i18nKey: 'apsis.btw.fields.streamThrottleMs',
      }),
    ),
})

export interface Config {
  storageDir?: string
  maxBranchesPerParent?: Volatile<number> | number
  streamThrottleMs?: Volatile<number> | number
}

export const name = 'apsis-btw'

export function apply(ctx: Context, config: Config = {}): void {
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })

  const storageDir = config.storageDir ?? dshHomePath('storages')
  let webBridge: BtwWebBridgeHandle | undefined

  const getCoreInfra = () =>
    (ctx as unknown as { get?(k: 'apsisCoreInfra'): Context['apsisCoreInfra'] | undefined }).get?.(
      'apsisCoreInfra',
    )

  const service = new BtwServiceImpl(ctx, {
    storageDir,
    getMaxBranchesPerParent: () => readVolatile(config.maxBranchesPerParent, 12),
    getStreamThrottleMs: () => readVolatile(config.streamThrottleMs, 120),
    onSnapshotChanged: () => {
      getCoreInfra()?.publishStreamTopic?.(BTW_SSE_TOPIC)
    },
    onInternalError: (where, err) => {
      getCoreInfra()?.reportError?.(where, err)
    },
  })

  ctx.provide('apsisBtw', service)

  // Register `'btw'` topic onto shared `/api/apsis/stream` multiplexed SSE bus
  ctx.inject(['apsisCoreInfra'], child => {
    child.effect(() => {
      const unreg = child.apsisCoreInfra.registerStreamTopic(BTW_SSE_TOPIC, () =>
        service.getSnapshot(),
      )
      return () => {
        unreg()
      }
    })
  })

  // Mount fail-closed HTTP routes when `webServer` is active
  ctx.inject(['webServer'], child => {
    child.effect(() => {
      const rejectUnauthorized = (req: IncomingMessage): number | undefined => {
        const conn = (
          ctx as unknown as { get?(k: 'connection'): HostConnectionGate | undefined }
        ).get?.('connection')
        if (!conn || typeof conn.requestRejection !== 'function') {
          return 503
        }
        return conn.requestRejection(req)
      }

      webBridge = mountBtwWebRoutes(child.webServer, service, rejectUnauthorized, (where, err) => {
        getCoreInfra()?.reportError?.(where, err)
      })

      return () => {
        webBridge?.dispose()
        webBridge = undefined
      }
    })
  })

  // Reconcile persisted index against session persistence once persistence mounts,
  // and re-run full cold discovery once BOTH `sessionPersistence` and `sessionQuery` are ready.
  const runReconcile = (): void => {
    void service.reconcileWithPersistence().catch(err => {
      getCoreInfra()?.reportError?.('btw:reconcile', err)
    })
  }
  ctx.inject(['sessionPersistence'], child => {
    child.effect(() => {
      runReconcile()
      return () => undefined
    })
  })
  ctx.inject(['sessionPersistence', 'sessionQuery' as never], child => {
    child.effect(() => {
      runReconcile()
      return () => undefined
    })
  })

  ctx.effect(() => async () => {
    webBridge?.dispose()
    webBridge = undefined
    await service.dispose()
  })
}

export default {
  name,
  Config,
  apply,
}
