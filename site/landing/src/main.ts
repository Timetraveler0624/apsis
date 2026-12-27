import { compact, initLanguage } from './ui'
import { downloads } from './downloads'
import { initMotion, stopped, onMotion } from './motion'
import { rainSound } from './sound'
import { story } from './story'
import './story.css'
import './atlas.css'
import './downloads.css'
import './responsive.css'

initLanguage()
initMotion()
rainSound()
downloads()
story()

const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
// Stay on the pocket renderer in touch and embedded browsers, including
// landscape. A desktop window can cross the breakpoint in either direction.
const fixedLight =
  matchMedia('(pointer: coarse)').matches ||
  connection?.saveData ||
  /MicroMessenger|aweme|BytedanceWebview|XiaoHongShu|Redbook/i.test(navigator.userAgent)
let small: Promise<void> | undefined
let large: Promise<void> | undefined
let failed = false
function enter() {
  const usePocket = !!(fixedLight || failed || compact.matches)
  // Setting display:none also stops the previous renderer via ResizeObserver.
  document.body.classList.toggle('pocket', usePocket)
  if (usePocket) {
    small ??= import('./scene/pocket').then((mod) => mod.pocket())
  } else if (!stopped()) {
    large ??= import('./scene/desktop')
      .then((mod) => mod.desktop())
      .catch((error) => {
        if (import.meta.env.DEV) console.warn('Using the still exposure.', error)
        failed = true
        enter()
      })
  }
}
if (compact.addEventListener) compact.addEventListener('change', enter)
else compact.addListener(enter)
onMotion(enter)
enter()
