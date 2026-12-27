'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const CHANNEL = 'apsis:desktop:native-theme-set'
const TITLEBAR_OVERLAY_CHANNEL = 'apsis:desktop:titlebar-overlay-set'
const FULLSCREEN_GET_CHANNEL = 'apsis:desktop:fullscreen:get'
const FULLSCREEN_CHANGE_CHANNEL = 'apsis:desktop:fullscreen:change'
const HOTKEY_GET_CHANNEL = 'apsis:desktop:hotkey:get'
const HOTKEY_SET_CHANNEL = 'apsis:desktop:hotkey:set'
const HOTKEY_RESET_CHANNEL = 'apsis:desktop:hotkey:reset'
const DESKTOP_PICK_DIRECTORY_CHANNEL = 'apsis:desktop:pick-directory'
const DESKTOP_PICK_FILE_CHANNEL = 'apsis:desktop:pick-file'
const DESKTOP_SAVE_TEXT_FILE_CHANNEL = 'apsis:desktop:save-text-file'
const DESKTOP_WRITE_CLIPBOARD_TEXT_CHANNEL = 'apsis:desktop:write-clipboard-text'
const DESKTOP_NAVIGATE_SESSION_CHANNEL = 'apsis:desktop:navigate-session'
const DESKTOP_CONSUME_NAV_CHANNEL = 'apsis:desktop:consume-pending-navigation'
const DESKTOP_PEEK_NAV_CHANNEL = 'apsis:desktop:peek-pending-navigation'
const DESKTOP_ACK_NAV_CHANNEL = 'apsis:desktop:ack-pending-navigation'
const DESKTOP_FLUSH_STORAGE_CHANNEL = 'apsis:desktop:flush-storage'
const UPDATE_CHANNEL = 'apsis:desktop:update:'

const VALID_SOURCES = new Set(['light', 'dark', 'system'])
const TITLEBAR_HEIGHT = process.platform === 'win32' || process.platform === 'linux' || process.platform === 'darwin' ? 36 : 0
const TITLEBAR_MODE =
  process.platform === 'win32' || process.platform === 'linux'
    ? 'overlay'
    : process.platform === 'darwin'
      ? 'inset'
      : 'native'

const OVERLAY_TRANSPARENT_BG = '#00000000'
const DEFAULT_DARK_SYMBOL = '#d4d3ce'
const DEFAULT_LIGHT_SYMBOL = '#1f2328'
const DEFAULT_DARK_WINDOW_BG = '#2e3440'
const DEFAULT_LIGHT_WINDOW_BG = '#ffffff'

function clampByte(n) {
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(255, Math.round(n)))
}

function toHex2(n) {
  return clampByte(n).toString(16).padStart(2, '0')
}

function cssColorToOpaqueHex(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim().toLowerCase()
  if (!s || s === 'transparent' || s === 'none') return null
  if (/^#[0-9a-f]{6}$/.test(s)) return s
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`
  }
  if (/^#[0-9a-f]{8}$/.test(s)) {
    if (s.slice(7, 9) === '00') return null
    return s.slice(0, 7)
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s)
  if (rgbMatch) {
    if (rgbMatch[4] !== undefined) {
      const alphaStr = rgbMatch[4]
      const alpha = alphaStr.endsWith('%')
        ? Number.parseFloat(alphaStr) / 100
        : Number.parseFloat(alphaStr)
      if (Number.isFinite(alpha) && alpha <= 0.001) return null
    }
    return `#${toHex2(Number(rgbMatch[1]))}${toHex2(Number(rgbMatch[2]))}${toHex2(Number(rgbMatch[3]))}`
  }
  const srgbMatch = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/.exec(s)
  if (srgbMatch) {
    if (srgbMatch[4] !== undefined) {
      const alphaStr = srgbMatch[4]
      const alpha = alphaStr.endsWith('%')
        ? Number.parseFloat(alphaStr) / 100
        : Number.parseFloat(alphaStr)
      if (Number.isFinite(alpha) && alpha <= 0.001) return null
    }
    return `#${toHex2(Number(srgbMatch[1]) * 255)}${toHex2(Number(srgbMatch[2]) * 255)}${toHex2(Number(srgbMatch[3]) * 255)}`
  }
  return null
}

function sendTitleBarOverlay(payload) {
  if (!payload || typeof payload !== 'object') return
  ipcRenderer.send(TITLEBAR_OVERLAY_CHANNEL, payload)
}

contextBridge.exposeInMainWorld(
  'apsisDesktop',
  Object.freeze({
    platform: process.platform,
    titlebar: Object.freeze({
      mode: TITLEBAR_MODE,
      height: TITLEBAR_HEIGHT,
    }),
    setTitleBarOverlay: (options) => sendTitleBarOverlay(options),
    isFullscreen: () => ipcRenderer.invoke(FULLSCREEN_GET_CHANNEL),
    onFullscreenChange: (callback) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, isFullscreen) => {
        callback(Boolean(isFullscreen))
      }
      ipcRenderer.on(FULLSCREEN_CHANGE_CHANNEL, listener)
      return () => {
        ipcRenderer.removeListener(FULLSCREEN_CHANGE_CHANNEL, listener)
      }
    },
    getGlobalHotkey: () => ipcRenderer.invoke(HOTKEY_GET_CHANNEL),
    setGlobalHotkey: (next) => ipcRenderer.invoke(HOTKEY_SET_CHANNEL, next),
    resetGlobalHotkey: () => ipcRenderer.invoke(HOTKEY_RESET_CHANNEL),
    pickDirectory: (options) => ipcRenderer.invoke(DESKTOP_PICK_DIRECTORY_CHANNEL, options),
    pickFile: (options) => ipcRenderer.invoke(DESKTOP_PICK_FILE_CHANNEL, options),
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
    flushStorage: () => ipcRenderer.send(DESKTOP_FLUSH_STORAGE_CHANNEL),
    getUpdateState: () => ipcRenderer.invoke(UPDATE_CHANNEL + 'get'),
    onUpdateState: (callback) => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event, state) => callback(Object.freeze(state))
      ipcRenderer.on(UPDATE_CHANNEL + 'state', listener)
      return () => ipcRenderer.removeListener(UPDATE_CHANNEL + 'state', listener)
    },
    checkForUpdates: () => ipcRenderer.invoke(UPDATE_CHANNEL + 'check'),
    setAutoCheckUpdates: (enabled) => ipcRenderer.invoke(UPDATE_CHANNEL + 'auto', enabled),
    setUpdateSource: (source) => ipcRenderer.invoke(UPDATE_CHANNEL + 'source', source),
    restartAndInstallUpdate: () => {
      // Synchronously persist all live composers before Chromium flushes localStorage.
      const saved = window.dispatchEvent(new Event('apsis:before-update', { cancelable: true }))
      if (saved) ipcRenderer.send(DESKTOP_FLUSH_STORAGE_CHANNEL)
      return ipcRenderer.invoke(UPDATE_CHANNEL + 'install', saved)
    },
    openUpdateDownload: () => ipcRenderer.invoke(UPDATE_CHANNEL + 'open'),
  }),
)

let started = false
let bodyObserverAttached = false
let lastSentThemeSource = null
let lastSentOverlayKey = null
let isFullscreen = false
let syncQueued = false

function applyFullscreenAttributes() {
  const root = document.documentElement
  if (!root) return
  if (isFullscreen) {
    root.setAttribute('data-apsis-desktop-fullscreen', 'true')
  } else {
    root.removeAttribute('data-apsis-desktop-fullscreen')
  }
}

function syncThemeSource() {
  const root = document.documentElement
  if (!root) return
  const value = root.getAttribute('data-ds-theme-source')
  if (typeof value === 'string' && VALID_SOURCES.has(value) && value !== lastSentThemeSource) {
    lastSentThemeSource = value
    ipcRenderer.send(CHANNEL, value)
  }
}

function resolveNativeDshDarkMode() {
  const body = document.body
  if (body && body.hasAttribute('data-ds-dark-theme')) return true
  const root = document.documentElement
  const source = root ? root.getAttribute('data-ds-theme-source') : null
  if (source === 'dark') return true
  if (source === 'light') return false
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  } catch {
    return true
  }
}

function syncDesktopChrome() {
  const root = document.documentElement
  if (!root) return

  if (TITLEBAR_MODE !== 'native') {
    if (root.getAttribute('data-apsis-desktop-titlebar') !== TITLEBAR_MODE) {
      root.setAttribute('data-apsis-desktop-titlebar', TITLEBAR_MODE)
    }
  }
  applyFullscreenAttributes()

  const apsisShell = document.querySelector('[data-apsis-root-shell]')
  const hasApsisShell = apsisShell !== null

  if (TITLEBAR_MODE === 'overlay') {
    if (hasApsisShell) {
      // Apsis owns the full-bleed frameless chrome — clear Native DSH's Windows bar hook.
      if (root.hasAttribute('data-windows-titlebar')) {
        root.removeAttribute('data-windows-titlebar')
      }
      if (root.hasAttribute('data-fullscreen')) {
        root.removeAttribute('data-fullscreen')
      }
      root.style.removeProperty('--dsh-windows-titlebar-height')
    } else {
      // Native DSH fallback: activate DSH's built-in Windows titlebar safe-area layout.
      if (!isFullscreen) {
        if (!root.hasAttribute('data-windows-titlebar')) {
          root.setAttribute('data-windows-titlebar', '')
        }
        root.style.setProperty('--dsh-windows-titlebar-height', `${TITLEBAR_HEIGHT}px`)
        if (root.hasAttribute('data-fullscreen')) {
          root.removeAttribute('data-fullscreen')
        }
      } else {
        if (!root.hasAttribute('data-windows-titlebar')) {
          root.setAttribute('data-windows-titlebar', '')
        }
        root.style.setProperty('--dsh-windows-titlebar-height', '0px')
        if (!root.hasAttribute('data-fullscreen')) {
          root.setAttribute('data-fullscreen', '')
        }
      }
    }
  }

  let symbolColor = DEFAULT_DARK_SYMBOL
  let backgroundColor = DEFAULT_DARK_WINDOW_BG

  if (hasApsisShell) {
    try {
      const style = window.getComputedStyle(apsisShell)
      const rootStyle = window.getComputedStyle(root)
      symbolColor =
        cssColorToOpaqueHex(style.getPropertyValue('--apsis-p-ink-dim')) ||
        cssColorToOpaqueHex(style.getPropertyValue('--apsis-text-dim')) ||
        cssColorToOpaqueHex(rootStyle.getPropertyValue('--apsis-p-ink-dim')) ||
        DEFAULT_DARK_SYMBOL
      backgroundColor =
        cssColorToOpaqueHex(style.getPropertyValue('--apsis-canvas')) ||
        cssColorToOpaqueHex(rootStyle.getPropertyValue('--apsis-canvas')) ||
        DEFAULT_DARK_WINDOW_BG
    } catch {
      symbolColor = DEFAULT_DARK_SYMBOL
      backgroundColor = DEFAULT_DARK_WINDOW_BG
    }
  } else {
    const isDark = resolveNativeDshDarkMode()
    symbolColor = isDark ? DEFAULT_DARK_SYMBOL : DEFAULT_LIGHT_SYMBOL
    backgroundColor = isDark ? DEFAULT_DARK_WINDOW_BG : DEFAULT_LIGHT_WINDOW_BG
    try {
      const bodyBg = document.body ? cssColorToOpaqueHex(window.getComputedStyle(document.body).backgroundColor) : null
      if (bodyBg) {
        backgroundColor = bodyBg
      }
    } catch {
      // Keep fallback window background color
    }
  }

  const overlayKey = `${OVERLAY_TRANSPARENT_BG}|${symbolColor}|${backgroundColor}|${TITLEBAR_HEIGHT}`
  if (overlayKey !== lastSentOverlayKey) {
    lastSentOverlayKey = overlayKey
    sendTitleBarOverlay({
      color: OVERLAY_TRANSPARENT_BG,
      symbolColor,
      backgroundColor,
      height: TITLEBAR_HEIGHT,
    })
  }
}

function scheduleChromeSync() {
  if (syncQueued) return
  syncQueued = true
  const flush = () => {
    syncQueued = false
    syncThemeSource()
    syncDesktopChrome()
  }
  if (!document.hidden && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(flush)
  } else {
    setTimeout(flush, 0)
  }
}

let bodyObserver = null

function attachBodyObserverIfReady() {
  if (bodyObserverAttached || !document.body) return
  bodyObserverAttached = true
  bodyObserver = new MutationObserver(() => {
    scheduleChromeSync()
  })
  bodyObserver.observe(document.body, {
    attributes: true,
    attributeFilter: ['data-ds-dark-theme', 'data-apsis-theme'],
  })
}

function startObserver() {
  const root = document.documentElement
  if (!root) return

  if (TITLEBAR_MODE !== 'native') {
    root.setAttribute('data-apsis-desktop-titlebar', TITLEBAR_MODE)
  }

  if (started) {
    attachBodyObserverIfReady()
    syncThemeSource()
    syncDesktopChrome()
    return
  }
  started = true

  attachBodyObserverIfReady()
  syncThemeSource()
  syncDesktopChrome()

  const rootObserver = new MutationObserver(() => {
    syncThemeSource()
    scheduleChromeSync()
  })
  rootObserver.observe(root, {
    attributes: true,
    attributeFilter: ['data-ds-theme-source', 'data-apsis-theme'],
  })

  const onShellSyncEvent = () => {
    scheduleChromeSync()
  }
  window.addEventListener('apsis:shell-chrome-sync', onShellSyncEvent)

  const onFullscreenChange = (_event, nextFullscreen) => {
    isFullscreen = Boolean(nextFullscreen)
    applyFullscreenAttributes()
    scheduleChromeSync()
  }
  ipcRenderer.on(FULLSCREEN_CHANGE_CHANNEL, onFullscreenChange)
  void ipcRenderer.invoke(FULLSCREEN_GET_CHANNEL).then(
    (initialFs) => {
      const next = Boolean(initialFs)
      if (next !== isFullscreen) {
        isFullscreen = next
        applyFullscreenAttributes()
        scheduleChromeSync()
      }
    },
    () => {},
  )

  let colorSchemeMedia = null
  const onColorSchemeChange = () => {
    scheduleChromeSync()
  }
  try {
    if (window.matchMedia) {
      colorSchemeMedia = window.matchMedia('(prefers-color-scheme: dark)')
      if (typeof colorSchemeMedia.addEventListener === 'function') {
        colorSchemeMedia.addEventListener('change', onColorSchemeChange)
      }
    }
  } catch {
    colorSchemeMedia = null
  }

  window.addEventListener(
    'pagehide',
    () => {
      rootObserver.disconnect()
      if (bodyObserver) bodyObserver.disconnect()
      window.removeEventListener('apsis:shell-chrome-sync', onShellSyncEvent)
      ipcRenderer.removeListener(FULLSCREEN_CHANGE_CHANNEL, onFullscreenChange)
      if (colorSchemeMedia && typeof colorSchemeMedia.removeEventListener === 'function') {
        colorSchemeMedia.removeEventListener('change', onColorSchemeChange)
      }
    },
    { once: true },
  )
}

if (document.documentElement) {
  startObserver()
}
if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', startObserver, { once: true })
}
window.addEventListener('load', scheduleChromeSync, { once: true })
