import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { en, LOCALE_DICTS, LOCALE_NS, zh, type BtwLocaleKey } from '../i18n.js'

export { en as localeEn, LOCALE_DICTS, LOCALE_NS, zh as localeZh, type BtwLocaleKey }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'apsis.btw': BtwLocaleKey
  }
}

export const name = 'apsis-btw-client'
export const inject = ['locale'] as const

export function apply(ctx: Context): () => void {
  const disposeLocale = ctx.locale.register(LOCALE_NS, LOCALE_DICTS)
  return () => {
    disposeLocale()
  }
}

export default {
  name,
  inject,
  apply,
}
