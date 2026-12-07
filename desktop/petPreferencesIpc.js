import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'

const PET_PREFERENCES_CHANNEL = 'desktop:pet-preferences'
const VALID_DATA_IMAGE_RE = /^data:image\/(?:png|webp|gif);base64,[A-Za-z0-9+/=]+$/u
const MAX_CUSTOM_IMAGE_CHARS = 6_000_000

export function normalizeDesktopPetPreferences(raw = {}) {
  const image = typeof raw?.customImage === 'string' ? raw.customImage.trim() : ''
  const customImage = image.length <= MAX_CUSTOM_IMAGE_CHARS && VALID_DATA_IMAGE_RE.test(image)
    ? image
    : ''
  const numericScale = Number(raw?.scale)
  const scale = Number.isFinite(numericScale)
    ? Math.min(1.8, Math.max(0.6, numericScale))
    : 1
  return { customImage, scale }
}

function readStoredPreferences(filePath) {
  try {
    return normalizeDesktopPetPreferences(JSON.parse(readFileSync(filePath, 'utf8')))
  } catch {
    return { customImage: '', scale: 1 }
  }
}

export function readStoredDesktopPetPreferences(userData) {
  return readStoredPreferences(path.join(userData, 'pet-preferences.json'))
}

/** Port-independent persistence for desktop pet image and scale inside userData. */
export function registerPetPreferencesIpc({
  app,
  ipcMain,
  assertTrusted,
  getMainWindow,
  getPetWindow,
}) {
  const filePath = path.join(app.getPath('userData'), 'pet-preferences.json')
  let cached = readStoredPreferences(filePath)

  ipcMain.handle('desktop:get-pet-preferences', (event) => {
    assertTrusted(event)
    return cached
  })

  ipcMain.handle('desktop:set-pet-preferences', async (event, payload = {}) => {
    assertTrusted(event)
    cached = normalizeDesktopPetPreferences(payload)
    try {
      await writeFile(filePath, JSON.stringify(cached), { encoding: 'utf8', mode: 0o600 })
    } catch { /* keep in-memory state if disk write is temporarily unavailable */ }
    for (const target of [getMainWindow?.(), getPetWindow?.()]) {
      if (target && !target.isDestroyed?.()) {
        target.webContents.send(PET_PREFERENCES_CHANNEL, cached)
      }
    }
    return cached
  })
}
