import { withPdfImageWorker } from '../utils/pdfImageProcess.js'
import { GeneratedArtifactFormatError } from './generatedArtifactFormatValidationError.js'

const workerUrl = new URL('./generatedArtifactValidationWorker.js', import.meta.url)

export async function runArtifactValidation({ operation, bytes, args }, signal) {
  try {
    // Defer file-backed reads until the shared PDF/image slot is available.
    return await withPdfImageWorker(workerUrl, run => run({
      operation, args, bytes: typeof bytes === 'function' ? bytes() : bytes,
    }), signal, 'validation')
  } catch (error) {
    if (!error.artifactValidationFailure) throw error
    throw new GeneratedArtifactFormatError(error.code, error.message, error.cause)
  }
}
