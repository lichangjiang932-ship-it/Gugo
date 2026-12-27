const executionShortStepStops = new WeakSet()

export function isExecutionShortStepStop(error) {
  return executionShortStepStops.has(error)
}

export async function cancelOpenReader(reader, reason, signal, { timeoutMs = null } = {}) {
  const closed = reader.closed
  if (signal.aborted || typeof closed?.then !== 'function') return false
  let onAbort, timer
  const interrupted = new Promise((resolve) => {
    onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    // A standard reader's cancel also fulfills when the stream is already
    // closed. Race its existing state before cancel can settle reader.closed.
    const open = Symbol()
    const stateBeforeCancel = Promise.race([closed, Promise.resolve(open)])
    const cancelled = Promise.all([stateBeforeCancel, reader.cancel(reason), closed])
      .then(([state]) => state === open)
    const attempts = [cancelled, interrupted]
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      attempts.push(new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) }))
    }
    return await Promise.race(attempts)
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

export function createExecutionShortStepStopper(controller, externalSignal) {
  let stoppedError = null
  return {
    async stop(reader, limit, { partialFrame = false, loopError = null } = {}) {
      const error = loopError || Object.assign(new Error(`模型思考达到本次短步上限（${limit} 字），尚未输出正文或开始工具调用。`), {
        code: 'REASONING_RUNAWAY', retryable: false, reasoningLimitChars: limit,
      })
      const cancelled = await cancelOpenReader(reader, error, controller.signal)
      if (controller.signal.aborted) throw controller.signal.reason
      if (!cancelled || partialFrame) {
        const unconfirmed = Object.assign(new Error('无法确认模型流在输出正文或开始工具调用之前由本机主动停止。'), {
          code: 'MODEL_STREAM_SHORT_STEP_UNCONFIRMED', retryable: false,
        })
        controller.abort(unconfirmed)
        throw unconfirmed
      }
      stoppedError = error
      controller.abort(error)
      throw error
    },
    // Certify only the exact error after the response iterator has unwound.
    // Caller cancellation can still win during reader cancellation or cleanup.
    confirm(error) {
      if (!stoppedError || error !== stoppedError) return error
      if (externalSignal?.aborted) return new DOMException('模型请求已取消。', 'AbortError')
      executionShortStepStops.add(error)
      return error
    },
  }
}
