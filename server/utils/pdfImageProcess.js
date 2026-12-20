import { fork } from 'node:child_process'
import { sanitizeChildEnv } from './sensitiveEnv.js'

const WORKER_TIMEOUT_MS = 120_000
const tools = { pending: new Set(), busy: false }
const validation = { pending: new Set(), busy: false }

function cancelled() {
  return Object.assign(new Error('Operation cancelled'), {
    name: 'AbortError', code: 'ABORT_ERR', statusCode: 499, cancelled: true,
  })
}

// Keep the slot until close, including after termination on Windows.
async function drain(queue) {
  if (queue.busy) return
  queue.busy = true
  for (const job of queue.pending) {
    queue.pending.delete(job)
    job.signal?.removeEventListener('abort', job.cancel)
    try {
      job.resolve(await job.task(request => execute(job.workerUrl, request, job.signal)))
    } catch (error) {
      job.reject(error)
    }
  }
  queue.busy = false
}

export function withPdfImageWorker(workerUrl, task, signal, kind = 'tool') {
  // This is a host policy. Requests cannot allocate arbitrary extra queues.
  const queue = kind === 'validation' && process.env.GUGO_PDF_IMAGE_WORKERS === '2' ? validation : tools
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled())
    const job = { workerUrl, task, signal, resolve, reject }
    job.cancel = () => {
      queue.pending.delete(job)
      reject(cancelled())
    }
    signal?.addEventListener('abort', job.cancel, { once: true })
    queue.pending.add(job)
    void drain(queue)
  })
}

function execute(workerUrl, { operation, args, bytes, sourceBytes, onRenderPage }, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled())
    const env = sanitizeChildEnv()
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
    const child = fork(workerUrl, [], {
      env, execArgv: [], windowsHide: true, serialization: 'advanced',
      stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
    })
    let result
    let failure
    const pages = []
    const fail = error => {
      failure ??= error
      if (child.pid && !child.killed) child.kill('SIGKILL')
    }
    const stop = () => fail(cancelled())
    // Cover startup, stdin, native processing and shutdown. A result alone
    // cannot release the slot: the old worker may still own native buffers.
    const deadline = setTimeout(() => {
      fail(Object.assign(new Error('PDF/image worker exceeded its 120 second deadline'), {
        code: 'PDF_IMAGE_WORKER_TIMEOUT', statusCode: 504, timeoutMs: WORKER_TIMEOUT_MS,
      }))
    }, WORKER_TIMEOUT_MS)
    deadline.unref?.()
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.on('message', message => {
      if (failure || signal?.aborted) return
      if (message.page) {
        if (!onRenderPage) return pages.push(message.page)
        // The host stages each page synchronously. Keep only metadata for the final result.
        const { buffer, ...page } = message.page
        try {
          onRenderPage(page, buffer, message.renderInfo)
          pages.push(page)
        } catch (error) {
          fail(error)
        }
      } else if (message.error) {
        failure = Object.assign(new Error(message.error.message), message.error)
      } else result = message.result
    })
    child.once('close', code => {
      clearTimeout(deadline)
      signal?.removeEventListener('abort', stop)
      if (failure) return reject(failure)
      if (code !== 0 || !result || (operation === 'render' && pages.length !== result.renderedPageCount)) {
        return reject(Object.assign(new Error('PDF/image worker exited without a complete result'), {
          code: 'PDF_IMAGE_WORKER_FAILED', statusCode: 500,
        }))
      }
      if (operation === 'render') result.pages = pages
      resolve(result)
    })
    if (signal?.aborted) return stop()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      child.send({ operation, args, length: (bytes?.length || 0) + (sourceBytes?.length || 0) }, error => {
        if (error) fail(error)
      })
      if (bytes) child.stdin.write(bytes)
      child.stdin.end(sourceBytes)
    } catch (error) {
      fail(error)
    }
  })
}
