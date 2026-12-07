import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_DESKTOP_PET_LAYOUT, resolveDesktopPetLayout } from '../shared/desktopPetLayout.js'
import { normalizeProductLanguage } from '../shared/productLanguage.js'
import { clampPetBounds } from './petBounds.js'
import { readStoredDesktopPetPreferences } from './petPreferencesIpc.js'

export const ALLOWED_PET_STATUS_KINDS = new Set([
  'idle',
  'thinking',
  'tool',
  'approval',
  'paused',
  'completed',
  'failed',
])

export function normalizePetStatusPayload(status) {
  const kind = ALLOWED_PET_STATUS_KINDS.has(status?.kind) ? status.kind : 'idle'
  const tool = kind === 'tool' || kind === 'approval'
    ? String(status?.tool || '').slice(0, 80)
    : ''
  return { kind, tool }
}

export function buildDesktopPetMenuTemplate({
  locale = 'en',
  onShowMainWindow,
  onHidePet,
} = {}) {
  const isZh = normalizeProductLanguage(locale, 'en') === 'zh'
  return [
    {
      label: isZh ? '打开 Gugo 主窗口' : 'Open Gugo',
      click: onShowMainWindow,
    },
    { type: 'separator' },
    {
      label: isZh ? '关闭宠物' : 'Close pet',
      click: onHidePet,
    },
  ]
}

export function resolveInitialPetWindowBounds(userData, screen) {
  const prefs = readStoredDesktopPetPreferences(userData)
  const layout = resolveDesktopPetLayout({
    customImage: Boolean(prefs.customImage),
    scale: prefs.scale,
  })
  const defaultBounds = {
    x: 80,
    y: 80,
    width: layout.windowWidth || DEFAULT_DESKTOP_PET_LAYOUT.windowWidth,
    height: layout.windowHeight || DEFAULT_DESKTOP_PET_LAYOUT.windowHeight,
  }
  let bounds = defaultBounds
  try {
    const saved = JSON.parse(readFileSync(path.join(userData, 'pet-window.json'), 'utf8'))
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) {
      bounds = { ...defaultBounds, x: saved.x, y: saved.y }
    }
  } catch { /* use safe default */ }
  return clampPetBounds(bounds, screen.getDisplayMatching(bounds))
}

export function createPetBoundsPersister(userData, delayMs = 250) {
  let timer = null
  let pending = null
  const filePath = path.join(userData, 'pet-window.json')
  const flush = () => {
    timer = null
    if (!pending) return
    const payload = pending
    pending = null
    void writeFile(filePath, JSON.stringify(payload)).catch(() => {})
  }
  return {
    schedule(bounds) {
      if (!Number.isFinite(bounds?.x) || !Number.isFinite(bounds?.y)) return
      pending = { x: bounds.x, y: bounds.y }
      if (timer) clearTimeout(timer)
      timer = setTimeout(flush, delayMs)
    },
    flush() {
      if (timer) clearTimeout(timer)
      flush()
    },
    cancel() {
      if (timer) clearTimeout(timer)
      timer = null
      pending = null
    },
  }
}

export function computeResizedPetBounds(current, layout, screen) {
  if (current.width === layout.windowWidth && current.height === layout.windowHeight) return null
  return clampPetBounds({
    x: Math.round(current.x + (current.width - layout.windowWidth) / 2),
    y: current.y + current.height - layout.windowHeight,
    width: layout.windowWidth,
    height: layout.windowHeight,
  }, screen.getDisplayMatching(current))
}

export function clampPetWindowToDisplay(window, screen) {
  if (!window || window.isDestroyed()) return
  const current = window.getBounds()
  const clamped = clampPetBounds(current, screen.getDisplayMatching(current))
  if (clamped.x !== current.x || clamped.y !== current.y) {
    window.setBounds({ ...current, x: clamped.x, y: clamped.y }, false)
  }
}

/**
 * Destroy the always-on-top, skipTaskbar pet window when the main window closes
 * so it cannot linger as an invisible single-instance zombie process locking
 * out future launches.
 */
export function closePetWindowWithMain(petWindow) {
  if (!petWindow || petWindow.isDestroyed()) return false
  try {
    petWindow.close()
  } catch {
    try { petWindow.destroy() } catch { /* already closed */ }
  }
  return true
}

/**
 * Focus an existing main window, or recreate and load it if it was closed while
 * the process remained alive (e.g. from second-instance or double-clicking pet).
 */
export function ensureMainWindowVisible({
  getMainWindow,
  setMainWindow,
  createMainWindow,
  applicationOrigin,
} = {}) {
  let window = getMainWindow?.() || null
  if (!window || window.isDestroyed()) {
    if (!applicationOrigin || typeof createMainWindow !== 'function') return null
    window = createMainWindow()
    setMainWindow?.(window)
    void window.loadURL(applicationOrigin)
  }
  if (window.isMinimized?.()) window.restore()
  window.show?.()
  window.focus?.()
  return window
}
