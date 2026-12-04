const CUSTOM_PRESETS_STORAGE_KEY = 'gugo:document-presets:v1'
const MAX_CUSTOM_PRESETS = 20
const VISUAL_ARTIFACT_EXT_RE = /\.(?:docx?|pptx?|pdf|html?)$/i

export const BUILTIN_DOCUMENT_PRESETS = Object.freeze([
  {
    id: 'builtin-prd',
    badgeKey: 'chatComposer.docPresetPrdBadge',
    titleKey: 'chatComposer.docPresetPrdTitle',
    summaryKey: 'chatComposer.docPresetPrdSummary',
    promptKey: 'chatComposer.docPresetPrdPrompt',
  },
  {
    id: 'builtin-docx',
    badgeKey: 'chatComposer.docPresetDocxBadge',
    titleKey: 'chatComposer.docPresetDocxTitle',
    summaryKey: 'chatComposer.docPresetDocxSummary',
    promptKey: 'chatComposer.docPresetDocxPrompt',
  },
  {
    id: 'builtin-pptx',
    badgeKey: 'chatComposer.docPresetPptxBadge',
    titleKey: 'chatComposer.docPresetPptxTitle',
    summaryKey: 'chatComposer.docPresetPptxSummary',
    promptKey: 'chatComposer.docPresetPptxPrompt',
  },
  {
    id: 'builtin-convert',
    badgeKey: 'chatComposer.docPresetConvertBadge',
    titleKey: 'chatComposer.docPresetConvertTitle',
    summaryKey: 'chatComposer.docPresetConvertSummary',
    promptKey: 'chatComposer.docPresetConvertPrompt',
  },
])

function resolveStorage(storage) {
  if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    return storage
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    return null
  }
  return null
}

function normalizeCustomPreset(item) {
  if (!item || typeof item !== 'object') return null
  const id = String(item.id || '').trim()
  const title = String(item.title || '').trim().slice(0, 80)
  const prompt = String(item.prompt || '').trim().slice(0, 4000)
  if (!id || !title || !prompt) return null
  return {
    id,
    title,
    prompt,
    updatedAt: Number(item.updatedAt) || Date.now(),
  }
}

export function loadCustomDocumentPresets(storage) {
  const target = resolveStorage(storage)
  if (!target) return []
  try {
    const raw = target.getItem(CUSTOM_PRESETS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.map(normalizeCustomPreset).filter(Boolean).slice(0, MAX_CUSTOM_PRESETS)
  } catch {
    return []
  }
}

export function saveCustomDocumentPreset({ id, title, prompt }, storage) {
  const cleanTitle = String(title || '').trim().slice(0, 80)
  const cleanPrompt = String(prompt || '').trim().slice(0, 4000)
  const existing = loadCustomDocumentPresets(storage)
  if (!cleanTitle || !cleanPrompt) return existing
  const presetId = String(id || '').trim() || `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const nextEntry = {
    id: presetId,
    title: cleanTitle,
    prompt: cleanPrompt,
    updatedAt: Date.now(),
  }
  const next = [nextEntry, ...existing.filter((item) => item.id !== presetId)].slice(0, MAX_CUSTOM_PRESETS)
  const target = resolveStorage(storage)
  if (target) {
    try {
      target.setItem(CUSTOM_PRESETS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage quota errors so composer remains usable.
    }
  }
  return next
}

export function deleteCustomDocumentPreset(id, storage) {
  const targetId = String(id || '').trim()
  const existing = loadCustomDocumentPresets(storage)
  if (!targetId) return existing
  const next = existing.filter((item) => item.id !== targetId)
  const target = resolveStorage(storage)
  if (target) {
    try {
      target.setItem(CUSTOM_PRESETS_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // Ignore storage errors.
    }
  }
  return next
}

export function applyDocumentPresetToInput(currentInput, presetPrompt) {
  const cleanPreset = String(presetPrompt || '').trim()
  if (!cleanPreset) return String(currentInput || '')
  const current = String(currentInput || '')
  if (!current.trim()) return cleanPreset
  if (current.includes(cleanPreset)) return current
  const separator = current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
  return `${current}${separator}${cleanPreset}`
}

export function isVisualInspectableFilename(filenameOrPath) {
  return VISUAL_ARTIFACT_EXT_RE.test(String(filenameOrPath || '').trim())
}

export function formatPreviewFileReference({ filePath = '', filename = '' } = {}) {
  const cleanPath = String(filePath || '').trim()
  const cleanName = String(filename || '').trim()
  if (cleanPath) {
    return /\s/.test(cleanPath) ? `@"${cleanPath}"` : `@${cleanPath}`
  }
  if (cleanName) {
    return /\s/.test(cleanName) ? `"${cleanName}"` : cleanName
  }
  return 'artifact'
}

export function buildPreviewRevisionPrompt({
  filePath = '',
  filename = '',
  location = '',
  note = '',
  t,
} = {}) {
  const cleanNote = String(note || '').trim()
  if (!cleanNote) return ''
  const fileRef = formatPreviewFileReference({ filePath, filename })
  const cleanLocation = String(location || '').trim()
  const visualTarget = isVisualInspectableFilename(filePath || filename)
  const translate = typeof t === 'function'
    ? t
    : (key, vars = {}) => {
        if (key === 'chatPreview.annotatePromptIntro') return `Please revise the file ${vars.fileRef}:`
        if (key === 'chatPreview.annotatePromptLocation') return `Target section/page: ${vars.location}`
        if (key === 'chatPreview.annotatePromptNote') return `Revision note: ${vars.note}`
        if (key === 'chatPreview.annotatePromptVisualFooter') {
          return 'Keep unrelated content intact, save the update, and call inspect_visual_artifact to visually verify the revised layout.'
        }
        return 'Keep unrelated content intact, save the update, and verify the result.'
      }
  const lines = [translate('chatPreview.annotatePromptIntro', { fileRef })]
  if (cleanLocation) {
    lines.push(translate('chatPreview.annotatePromptLocation', { location: cleanLocation }))
  }
  lines.push(translate('chatPreview.annotatePromptNote', { note: cleanNote }))
  lines.push(translate(visualTarget ? 'chatPreview.annotatePromptVisualFooter' : 'chatPreview.annotatePromptFooter'))
  return lines.join('\n')
}
