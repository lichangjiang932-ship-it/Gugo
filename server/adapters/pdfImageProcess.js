import { withPdfImageWorker } from '../utils/pdfImageProcess.js'

const workerUrl = new URL('./pdfImageWorker.js', import.meta.url)

export function withPdfImageSlot(task, signal) {
  return withPdfImageWorker(workerUrl, task, signal)
}

export function runPdfImageProcess(prepare, signal) {
  return withPdfImageSlot(run => run(prepare()), signal)
}
