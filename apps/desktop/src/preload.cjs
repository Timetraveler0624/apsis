'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const CHANNEL = 'apsis:desktop:native-theme-set'
const HOTKEY_GET_CHANNEL = 'apsis:desktop:hotkey:get'
const HOTKEY_SET_CHANNEL = 'apsis:desktop:hotkey:set'
const HOTKEY_RESET_CHANNEL = 'apsis:desktop:hotkey:reset'
const VALID_SOURCES = new Set(['light', 'dark', 'system'])

contextBridge.exposeInMainWorld(
  'apsisDesktop',
  Object.freeze({
    platform: process.platform,
    getGlobalHotkey: () => ipcRenderer.invoke(HOTKEY_GET_CHANNEL),
    setGlobalHotkey: (next) => ipcRenderer.invoke(HOTKEY_SET_CHANNEL, next),
    resetGlobalHotkey: () => ipcRenderer.invoke(HOTKEY_RESET_CHANNEL),
  }),
)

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
