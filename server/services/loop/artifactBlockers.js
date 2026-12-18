// Incomplete-artifact blocker construction shared by loop phases.
// Kept separate so the completion phase module stays within the kernel
// source line budget.
import { ARTIFACT_DELIVERY_INCOMPLETE_REASON } from '../turnTerminalProjection.js'

const MISSING_ARTIFACT_BLOCKER = Object.freeze({ reason: ARTIFACT_DELIVERY_INCOMPLETE_REASON })
const ARTIFACT_REQUIREMENT_BY_TOOL = Object.freeze({
  create_pptx: 'deliverable_pptx',
  create_docx: 'deliverable_docx',
  create_xlsx: 'deliverable_xlsx',
  create_html_app: 'deliverable_html',
  create_pdf: 'deliverable_pdf',
  generate_image: 'deliverable_image',
  render_pdf_pages: 'deliverable_image',
})

export function missingArtifactBlocker(missingArtifactTools = []) {
  const missingRequirements = [...new Set(
    (Array.isArray(missingArtifactTools) ? missingArtifactTools : [])
      .map((toolName) => ARTIFACT_REQUIREMENT_BY_TOOL[String(toolName || '').trim()])
      .filter(Boolean),
  )]
  return missingRequirements.length > 0
    ? { ...MISSING_ARTIFACT_BLOCKER, missingRequirements }
    : MISSING_ARTIFACT_BLOCKER
}
