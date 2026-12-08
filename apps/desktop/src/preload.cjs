'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const CHANNEL = 'apsis:desktop:native-theme-set'
const HOTKEY_GET_CHANNEL = 'apsis:desktop:hotkey:get'
const HOTKEY_SET_CHANNEL = 'apsis:desktop:hotkey:set'
const HOTKEY_RESET_CHANNEL = 'apsis:desktop:hotkey:reset'
const DESKTOP_PICK_DIRECTORY_CHANNEL = 'apsis:desktop:pick-directory'
const DESKTOP_SAVE_TEXT_FILE_CHANNEL = 'apsis:desktop:save-text-file'
const DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL = 'apsis:desktop:write-clipboard-text'
const DESKTOP_NAVIGATE_SESSION_CHANNEL = 'apsis:desktop:navigate-session'
const DESKTOP_CONSUME_NAV_CHANNEL = 'apsis:desktop:consume-pending-navigation'
const DESKTOP_PEEK_NAV_CHANNEL = 'apsis:desktop:peek-pending-navigation'
const DESKTOP_ACK_NAV_CHANNEL = 'apsis:desktop:ack-pending-navigation'
const VALID_SOURCES = new Set(['light', 'dark', 'system'])

contextBridge.exposeInMainWorld(
  'apsisDesktop',
  Object.freeze({
    platform: process.platform,
    getGlobalHotkey: () => ipcRenderer.invoke(HOTKEY_GET_CHANNEL),
    setGlobalHotkey: (next) => ipcRenderer.invoke(HOTKEY_SET_CHANNEL, next),
    resetGlobalHotkey: () => ipcRenderer.invoke(HOTKEY_RESET_CHANNEL),
    pickDirectory: (options) => ipcRenderer.invoke(DESKTOP_PICK_DIRECTORY_CHANNEL, options),
    saveTextFile: (options) => ipcRenderer.invoke(DESKTOP_SAVE_TEXT_FILE_CHANNEL, options),
    writeClipboardText: (text) => ipcRenderer.invoke(DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL, text),
    onNavigateSession: (callback) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, payload) => {
        callback(payload)
      }
      ipcRenderer.on(DESKTOP_NAVIGATE_SESSION_CHANNEL, listener)
      return () => {
        ipcRenderer.removeListener(DESKTOP_NAVIGATE_SESSION_CHANNEL, listener)
      }
    },
    consumePendingNavigation: () => ipcRenderer.invoke(DESKTOP_CONSUME_NAV_CHANNEL),
    peekPendingNavigation: () => ipcRenderer.invoke(DESKTOP_PEEK_NAV_CHANNEL),
    ackPendingNavigation: (id) => ipcRenderer.invoke(DESKTOP_ACK_NAV_CHANNEL, id),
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
