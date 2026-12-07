export const DESKTOP_PET_CUSTOM_IMAGE_KEY = 'gugo:desktop-pet:custom-image:v1'
export const DESKTOP_PET_SCALE_KEY = 'gugo:desktop-pet:scale:v1'

let memoryFallback = null

function storage() {
  try { return globalThis.localStorage } catch { return null }
}

export function readDesktopPetPreferences() {
  const source = storage()
  let storedScale = NaN
  let storedImage = ''
  try {
    storedScale = Number(source?.getItem(DESKTOP_PET_SCALE_KEY))
    storedImage = source?.getItem(DESKTOP_PET_CUSTOM_IMAGE_KEY) || ''
  } catch { /* storage blocked */ }
  const customImage = storedImage || memoryFallback?.customImage || ''
  const rawScale = Number.isFinite(storedScale) && storedScale >= 0.6 && storedScale <= 1.8
    ? storedScale
    : memoryFallback?.scale
  return {
    customImage,
    scale: Number.isFinite(rawScale) && rawScale >= 0.6 && rawScale <= 1.8 ? rawScale : 1,
  }
}

export function writeDesktopPetPreferences({ customImage = '', scale = 1 }, { syncDesktop = true } = {}) {
  const normalizedScale = Math.min(1.8, Math.max(0.6, Number(scale) || 1))
  const normalizedImage = typeof customImage === 'string' ? customImage : ''
  memoryFallback = { customImage: normalizedImage, scale: normalizedScale }
  const source = storage()
  if (source) {
    try {
      source.setItem(DESKTOP_PET_SCALE_KEY, String(normalizedScale))
    } catch { /* ignore quota / storage access errors */ }
    try {
      if (normalizedImage) source.setItem(DESKTOP_PET_CUSTOM_IMAGE_KEY, normalizedImage)
      else source.removeItem(DESKTOP_PET_CUSTOM_IMAGE_KEY)
    } catch {
      // Custom image exceeded browser localStorage quota (e.g. >2MB PNG/GIF).
      // Keep it in memory and rely on Electron IPC file persistence when available.
      try { source.removeItem(DESKTOP_PET_CUSTOM_IMAGE_KEY) } catch { /* ignore */ }
    }
  }
  globalThis.dispatchEvent?.(new CustomEvent('gugo:desktop-pet-preferences'))
  if (syncDesktop) {
    globalThis.window?.gugoDesktop?.setPetPreferences?.({
      customImage: normalizedImage,
      scale: normalizedScale,
    })?.catch?.(() => {})
  }
}

export async function hydrateDesktopPetPreferences() {
  const local = readDesktopPetPreferences()
  const readRemote = globalThis.window?.gugoDesktop?.getPetPreferences
  if (typeof readRemote !== 'function') return local
  try {
    const remote = await readRemote()
    if (!remote || typeof remote !== 'object') return local
    const next = {
      customImage: typeof remote.customImage === 'string' ? remote.customImage : '',
      scale: Number.isFinite(Number(remote.scale)) && Number(remote.scale) >= 0.6 && Number(remote.scale) <= 1.8
        ? Number(remote.scale)
        : 1,
    }
    if (!next.customImage && local.customImage) {
      writeDesktopPetPreferences(local, { syncDesktop: true })
      return local
    }
    if (next.customImage !== local.customImage || next.scale !== local.scale) {
      writeDesktopPetPreferences(next, { syncDesktop: false })
    }
    return next
  } catch {
    return local
  }
}

export function validateDesktopPetImage(file) {
  if (!file || !['image/png', 'image/webp', 'image/gif'].includes(file.type)) {
    return 'invalidType'
  }
  if (file.size > 4 * 1024 * 1024) return 'tooLarge'
  return ''
}
