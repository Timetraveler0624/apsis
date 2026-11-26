'use strict'

const { ipcRenderer } = require('electron')

const CHANNEL = 'apsis:desktop:native-theme-set'
const VALID_SOURCES = new Set(['light', 'dark', 'system'])

let started = false
let lastSent = null

function syncThemeSource() {
  const root = document.documentElement
  if (!root) return
  const value = root.getAttribute('data-ds-theme-source')
  if (typeof value === 'string' && VALID_SOURCES.has(value) && value !== lastSent) {
    lastSent = value
    ipcRenderer.send(CHANNEL, value)
  }
}

function startObserver() {
  if (started) {
    syncThemeSource()
    return
  }
  const root = document.documentElement
  if (!root) return
  started = true
  syncThemeSource()
  const observer = new MutationObserver(syncThemeSource)
  observer.observe(root, { attributes: true, attributeFilter: ['data-ds-theme-source'] })
  window.addEventListener('unload', () => observer.disconnect(), { once: true })
}

if (document.documentElement) {
  startObserver()
}
if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startObserver, { once: true })
}
