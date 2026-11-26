export const APSIS_SHELL_LOCALE_NS = 'apsis.shell'

export const APSIS_SHELL_ZH = {
  'brand.title': 'Apsis · 星回',
  'slotError.title': '这里没加载出来',
  'slotError.plugin': '出错的插件：{id}',
  'slotError.reload': '重新加载',
  'slotError.unknownPlugin': '未知插件',
  'shellError.title': 'Apsis 界面出错了',
  'shellError.reload': '重新加载',
  'shellError.switchNative': '切换到原生界面',
  'shellError.switching': '正在切换到原生界面…',
  'shellError.switchFailed': '切换失败，请重试',
  'shortcut.toggleSidebar': '展开／收起左侧栏',
  'resize.rightbar': '调整右栏宽度',
} as const

export type ApsisShellLocaleKey = keyof typeof APSIS_SHELL_ZH

export const APSIS_SHELL_EN: Readonly<Record<ApsisShellLocaleKey, string>> = {
  'brand.title': 'Apsis',
  'slotError.title': 'This area failed to load',
  'slotError.plugin': 'Plugin: {id}',
  'slotError.reload': 'Reload',
  'slotError.unknownPlugin': 'unknown',
  'shellError.title': 'Apsis UI ran into an error',
  'shellError.reload': 'Reload',
  'shellError.switchNative': 'Switch to native UI',
  'shellError.switching': 'Switching to native UI…',
  'shellError.switchFailed': 'Failed to switch, please retry',
  'shortcut.toggleSidebar': 'Toggle left sidebar',
  'resize.rightbar': 'Resize right panel',
}

export const APSIS_SHELL_LOCALES = {
  zh: APSIS_SHELL_ZH,
  en: APSIS_SHELL_EN,
} as const

export type ShellTranslate = (
  key: ApsisShellLocaleKey,
  params?: Readonly<Record<string, unknown>>,
) => string

export function interpolateTemplate(
  template: string,
  params?: Readonly<Record<string, unknown>>,
): string {
  if (!params) return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(params, name)) return match
    const value = params[name]
    return value === undefined || value === null ? '' : String(value)
  })
}

export function detectDocumentLocale(doc?: Document): 'zh' | 'en' {
  const targetDoc = doc ?? (typeof document !== 'undefined' ? document : undefined)
  const docLang = targetDoc?.documentElement?.lang?.trim().toLowerCase()
  if (docLang) {
    return docLang.startsWith('zh') ? 'zh' : 'en'
  }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
  }
  return 'zh'
}

export function createShellTranslator(lang: 'zh' | 'en' = detectDocumentLocale()): ShellTranslate {
  const dict = lang === 'en' ? APSIS_SHELL_EN : APSIS_SHELL_ZH
  return (key, params) => interpolateTemplate(dict[key], params)
}
