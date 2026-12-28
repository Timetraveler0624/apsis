import { DOCS, DOCS_EN } from './release'

export function $<T extends Element = HTMLElement>(query: string, scope: ParentNode = document) {
  const el = scope.querySelector<T>(query)
  if (!el) throw new Error('Missing element ' + query)
  return el
}
export const $$ = <T extends Element = HTMLElement>(q: string, scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<T>(q))
export const clamp = (v: number, min = 0, max = 1) => Math.max(min, Math.min(max, v))
export const smooth = (v: number) => {
  const x = clamp(v)
  return x * x * (3 - 2 * x)
}
export const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
export const compact = window.matchMedia(
  '(max-width: 920px), (orientation:portrait), (pointer:coarse), (max-height:500px)',
)
export const icon = (name: string) => '<svg class="ico" aria-hidden="true"><use href="#' + name + '"/></svg>'
export function remember(key: string, value?: string | null) {
  // No dependency on storage. In a private webview each choice is session-only.
  try {
    if (value === null) localStorage.removeItem('apsis.site.' + key)
    else if (value !== undefined) localStorage.setItem('apsis.site.' + key, value)
    return localStorage.getItem('apsis.site.' + key)
  } catch {
    return null
  }
}
const urlLang = new URLSearchParams(location.search).get('lang')
const explicitLang = urlLang === 'en' || urlLang === 'zh' ? urlLang : null
if (explicitLang) remember('lang', explicitLang)
let english = (explicitLang || remember('lang')) === 'en'
export const en = () => english
export const t = (zh: string, eng: string) => (english ? eng : zh)
const listeners = new Set<() => void>()
export function localized(callback: () => void) {
  listeners.add(callback)
  callback()
  return () => listeners.delete(callback)
}
export function initLanguage() {
  const fragments = $$('[data-en]').map((node) => ({
    node,
    zh: node.textContent || '',
    en: node.dataset.en!,
  }))
  const labels = $$('[data-en-label]').map((node) => ({
    node,
    zh: node.getAttribute('aria-label')!,
    en: node.dataset.enLabel!,
  }))
  const alts = $$('[data-en-alt]').map((node) => ({
    node,
    zh: node.getAttribute('alt')!,
    en: node.dataset.enAlt!,
  }))
  const docsLinks = $$<HTMLAnchorElement>('a[data-docs-link]')
  const meta = $<HTMLMetaElement>('meta[name=description]')
  const title = $('title')
  const cnTitle = document.title
  const enTitle = title.dataset.titleEn || 'Apsis — Open-source AI companions with long-term memory'
  const cnDescription = meta.content
  const btn = $('#language')
  function render() {
    document.documentElement.lang = t('zh-CN', 'en')
    document.title = t(cnTitle, enTitle)
    meta.content = t(
      cnDescription,
      meta.dataset.contentEn ||
        'An open-source desktop app for AI companions with long-term memory, shared conversations, a 3D star atlas and local tools on Windows, macOS and Linux.',
    )
    for (const f of fragments) f.node.textContent = t(f.zh, f.en)
    for (const a of labels) a.node.setAttribute('aria-label', t(a.zh, a.en))
    for (const a of alts) a.node.setAttribute('alt', t(a.zh, a.en))
    for (const link of docsLinks) link.setAttribute('href', t(DOCS, DOCS_EN))
    btn.setAttribute('lang', t('en', 'zh-CN'))
    for (const callback of listeners) callback()
  }
  btn.addEventListener('click', () => {
    english = !english
    remember('lang', t('zh', 'en'))
    if (urlLang) {
      const url = new URL(location.href)
      url.searchParams.set('lang', t('zh', 'en'))
      history.replaceState(null, '', url)
    }
    render()
  })
  render()
}
export function animateChange(node: HTMLElement, motion = true) {
  if (reduced.matches || !motion || !node.animate || document.body.dataset.paused === 'true') return
  node.animate(
    [
      { opacity: 0.24, transform: 'translateY(7px)' },
      { opacity: 1, transform: 'translateY(0)' },
    ],
    { duration: 390, easing: 'cubic-bezier(.16,.68,.23,1)' },
  )
}
