import { servePdfImageWorker } from '../utils/pdfImageWorker.js'

servePdfImageWorker(async ({ operation, args, bytes }, send) => {
  switch (operation) {
    case 'render': {
      const { renderPages } = await import('./pdfNativeReaders.js')
      return renderPages(args, bytes, (page, renderInfo) => send({ page, renderInfo }))
    }
    case 'text': {
      const { extractText } = await import('./pdfNativeReaders.js')
      return extractText(args, bytes)
    }
    case 'visual': {
      const { verifyVisualEvidence } = await import('./pdfNativeLayout.js')
      return verifyVisualEvidence(args, bytes)
    }
    case 'imageInfo':
    case 'imageTransform': {
      const { processImage } = await import('./imageNative.js')
      return processImage(operation, args)
    }
    default: throw new Error('Unknown PDF/image worker operation')
  }
})
