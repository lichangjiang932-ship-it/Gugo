import { servePdfImageWorker } from '../utils/pdfImageWorker.js'

servePdfImageWorker(async ({ operation, args, bytes }) => {
  switch (operation) {
    case 'validateImage': {
      const { decodeArtifactImage } = await import('./generatedArtifactImageValidation.js')
      return decodeArtifactImage(bytes, args.extension, args.limits)
    }
    case 'validatePdf': {
      const { decodeArtifactPdf } = await import('./generatedArtifactPdfValidation.js')
      return decodeArtifactPdf(bytes)
    }
    default: throw new Error('Unknown artifact validation operation')
  }
})
