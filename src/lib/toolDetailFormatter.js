import { redactSensitiveText } from '../../shared/sensitiveText.js'

const MAX_PREVIEW_LINES = 180
const MAX_PREVIEW_CHARS = 12_000

function tryParseJson(value) {
  if (!value) return null
  if (typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function extractEditDiffView(name, args) {
  if (!args || typeof args !== 'object') return null
  const filePath = String(args.path || args.file_path || '').trim()
  if (name === 'edit_file') {
    const oldStr = typeof args.old_string === 'string'
      ? args.old_string
      : (typeof args.oldText === 'string' ? args.oldText : null)
    const newStr = typeof args.new_string === 'string'
      ? args.new_string
      : (typeof args.newText === 'string' ? args.newText : null)
    if (oldStr == null && newStr == null) return null
    const lines = []
    if (oldStr) {
      for (const line of redactSensitiveText(oldStr).replace(/\r\n/g, '\n').split('\n')) {
        lines.push({ type: 'del', text: line })
      }
    }
    if (newStr) {
      for (const line of redactSensitiveText(newStr).replace(/\r\n/g, '\n').split('\n')) {
        lines.push({ type: 'add', text: line })
      }
    }
    return {
      path: filePath,
      lines: lines.slice(0, MAX_PREVIEW_LINES),
      truncated: lines.length > MAX_PREVIEW_LINES,
      raw: lines.map((l) => `${l.type === 'add' ? '+' : '-'}${l.text}`).join('\n'),
    }
  }
  if (name === 'patch_file' || name === 'apply_patch') {
    const patch = String(args.patch || args.diff || '').trim()
    if (!patch) return null
    const rawLines = redactSensitiveText(patch).replace(/\r\n/g, '\n').split('\n')
    const lines = rawLines.slice(0, MAX_PREVIEW_LINES).map((line) => {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
        return { type: 'meta', text: line }
      }
      if (line.startsWith('+')) return { type: 'add', text: line.slice(1) }
      if (line.startsWith('-')) return { type: 'del', text: line.slice(1) }
      return { type: 'context', text: line.startsWith(' ') ? line.slice(1) : line }
    })
    return {
      path: filePath,
      lines,
      truncated: rawLines.length > MAX_PREVIEW_LINES,
      raw: redactSensitiveText(patch).slice(0, MAX_PREVIEW_CHARS),
    }
  }
  return null
}

export function extractReadableFileResult(name, resultValue) {
  if (name !== 'read_file' && name !== 'read_artifact_source') return null
  const parsed = tryParseJson(resultValue)
  if (!parsed || parsed.ok === false) return null
  const text = typeof parsed.content === 'string'
    ? parsed.content
    : (typeof parsed.text === 'string' ? parsed.text : null)
  if (text == null) return null
  const metaParts = []
  if (Number.isFinite(Number(parsed.startLine)) && Number.isFinite(Number(parsed.endLine))) {
    metaParts.push(`L${parsed.startLine}–L${parsed.endLine}`)
  }
  if (Number.isFinite(Number(parsed.totalLines)) && Number(parsed.totalLines) > 0) {
    metaParts.push(`${parsed.totalLines} lines`)
  }
  if (Number.isFinite(Number(parsed.bytes)) && Number(parsed.bytes) > 0) {
    metaParts.push(`${parsed.bytes} B`)
  }
  return {
    text: redactSensitiveText(text).slice(0, MAX_PREVIEW_CHARS),
    meta: metaParts.join(' · '),
  }
}

export function extractWriteContentView(name, args) {
  if (name !== 'write_file' || !args || typeof args !== 'object') return null
  if (typeof args.content !== 'string') return null
  const text = redactSensitiveText(args.content).slice(0, MAX_PREVIEW_CHARS)
  const lineCount = text ? text.split(/\r?\n/).length : 0
  return {
    path: String(args.path || args.file_path || '').trim(),
    text,
    lineCount,
  }
}

export function extractVisualInspectionView(name, resultValue) {
  if (name !== 'inspect_visual_artifact' && name !== 'browser_screenshot') return null
  const parsed = tryParseJson(resultValue)
  if (!parsed || parsed.ok === false) return null
  const badges = []
  if (parsed.width && parsed.height) badges.push(`${parsed.width}×${parsed.height}`)
  if (parsed.page && parsed.totalPages) badges.push(`${parsed.page}/${parsed.totalPages}`)
  if (parsed.renderer) badges.push(String(parsed.renderer))
  if (parsed.bytes) badges.push(`${Math.round(Number(parsed.bytes) / 1024)} KB`)
  const mime = String(parsed.image?.mimeType || '')
  const b64 = typeof parsed.image?.data === 'string' ? parsed.image.data : ''
  const dataUrl = /^image\/(?:png|jpeg|webp)$/i.test(mime) && b64.length > 0 && b64.length < 3_000_000
    ? `data:${mime};base64,${b64}`
    : ''
  return {
    path: String(parsed.path || '').trim(),
    badges,
    dataUrl,
  }
}
