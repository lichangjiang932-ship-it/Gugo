import { createContext, useContext } from 'react'
import { buildPreviewRevisionPrompt, formatPreviewFileReference, isVisualInspectableFilename } from '../../../lib/documentPresets.js'

export const ReviewComments = createContext(null)
export const useReviewComments = () => useContext(ReviewComments)

function commentLocation({ location, target }) {
  return [location?.trim(), target?.label?.trim()].filter(Boolean).join(' · ')
}

export function revisionPrompt(comment, t) {
  const { page, filePath, filename, target, note } = comment
  if (!note?.trim()) return ''
  if (page) {
    const label = target?.label?.trim()
    return label ? t('chatPreview.pageComment', { page, target: label, note: note.trim() }) : ''
  }
  return buildPreviewRevisionPrompt({ filePath, filename, note, t, location: commentLocation(comment) })
}

export function useReviewInput(input) {
  const review = useReviewComments()
  return review?.text ? [input, review.text].filter(Boolean).join('\n\n') : input
}

export function sameReviewFile(first, next) {
  if (first.page || next.page) return false
  const path = first.filePath?.trim()
  if (path || next.filePath?.trim()) return path === next.filePath?.trim()
  return Boolean(first.viewport && first.viewport === next.viewport && first.filename === next.filename)
}

function fileGroup(items, start, end, t) {
  const file = items[start]
  const fileRef = formatPreviewFileReference(file)
  const lines = [t('chatPreview.annotatePromptIntro', { fileRef })]
  for (let index = start; index < end; index++) {
    const location = commentLocation(items[index])
    const note = t('chatPreview.annotatePromptNote', { note: items[index].note.trim() })
    const position = location ? t('chatPreview.annotatePromptLocation', { location }) + '\n' : ''
    lines.push((index + 1) + '. ' + position + note)
  }
  const visual = isVisualInspectableFilename(file.filePath || file.filename)
  lines.push(t(visual ? 'chatPreview.annotatePromptVisualFooter' : 'chatPreview.annotatePromptFooter'))
  return lines.join('\n')
}

export function formatComments(items, t) {
  if (items.some(item => !item.note?.trim())) return ''
  const blocks = []
  for (let start = 0; start < items.length;) {
    const item = items[start]
    let end = start + 1
    // Only combine adjacent edits with a known identity. Pin numbers follow input order.
    while (t && end < items.length && sameReviewFile(item, items[end])) end++
    if (end === start + 1) {
      const prompt = revisionPrompt(item, t)
      if (!prompt) return ''
      blocks.push((start + 1) + '. ' + prompt)
    } else {
      blocks.push(fileGroup(items, start, end, t))
    }
    start = end
  }
  return blocks.join('\n\n')
}
