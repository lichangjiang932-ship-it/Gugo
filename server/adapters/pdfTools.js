import { PDF_TOOL_SPECS } from '../utils/pdfToolSpecs.js'
import { pdfError } from './pdfReaderSupport.js'

export { PDF_TOOL_SPECS }

export async function dispatchPdfTool(name, args = {}, options = {}) {
  const { userId = null, signal = null } = options
  if (name === 'pdf_transform') {
    const { pdfTransform } = await import('./pdfToolTransforms.js')
    return pdfTransform(args, { userId, signal })
  }
  const { pdfInfo, pdfText, renderPdfPages } = await import('./pdfToolReaders.js')
  switch (name) {
    case 'pdf_info': return pdfInfo(args, { userId })
    case 'pdf_text': return pdfText(args, options)
    case 'render_pdf_pages': return renderPdfPages(args, options)
    default: throw pdfError(`unknown PDF tool: ${name}`, 404, 'PDF_TOOL_NOT_FOUND')
  }
}
