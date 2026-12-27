import { textTokens } from '../../shared/textTokenEstimate.js'

const IMAGE_CONTEXT_TOKENS = 256
const DATA_IMAGE_URL_PATTERN = /data:image\/[a-z0-9.+-]+(?:;[^,\s]*)?;base64,[a-z0-9+/=\r\n]+/giu

function isImageContextPart(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const type = String(value.type || '').toLowerCase()
  return type === 'image_url'
    || type === 'input_image'
    || type === 'image'
    || Object.hasOwn(value, 'image_url')
}

function compactContextValueForEstimate(value, state) {
  if (typeof value === 'string') {
    return value.replace(DATA_IMAGE_URL_PATTERN, () => {
      state.imageCount += 1
      return '[inline image]'
    })
  }
  if (Array.isArray(value)) return value.map((item) => compactContextValueForEstimate(item, state))
  if (!value || typeof value !== 'object') return value
  if (isImageContextPart(value)) {
    state.imageCount += 1
    return { type: String(value.type || 'image_url'), image: '[image]' }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, compactContextValueForEstimate(item, state)]),
  )
}

function contextValueTokens(value) {
  const state = { imageCount: 0 }
  const compacted = compactContextValueForEstimate(value, state)
  return textTokens(compacted) + (state.imageCount * IMAGE_CONTEXT_TOKENS)
}

export function estimateContextTokens(messages = [], tools = []) {
  const messageTokens = (Array.isArray(messages) ? messages : [])
    .reduce((total, message) => total + 6 + contextValueTokens(message), 0)
  return messageTokens + contextValueTokens(Array.isArray(tools) ? tools : []) + 16
}
