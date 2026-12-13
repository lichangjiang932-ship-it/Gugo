import { createJobRuntimeScheduler } from './jobRuntimeScheduler.js'
import { runJobRuntimeTick } from './jobRuntimeTick.js'
import { DEFAULT_JOB_RUNTIME_TICK_DEPENDENCIES } from './jobRuntimeTickDependencies.js'

export function createJobRuntimeLoopHost({
  runtime,
  tickMs = 250,
  maxConcurrency = process.env.JOB_RUNTIME_CONCURRENCY,
  runTick = () => runJobRuntimeTick.call(runtime, DEFAULT_JOB_RUNTIME_TICK_DEPENDENCIES),
  sweepApprovals = null,
  approvalSweepMs = 30_000,
  onError = (error) => console.error('[jobs] tick failed:', error?.stack || error),
} = {}) {
  const activeTicks = new Set()
  let shutdownRequested = false
  let shutdownPromise = null
  let approvalSweepTimer = null
  const stopApprovalSweep = () => {
    clearInterval(approvalSweepTimer)
    approvalSweepTimer = null
  }
  const runApprovalSweep = () => {
    try { sweepApprovals() } catch (error) { onError(error) }
  }

  const host = {
    activeTicks,
    get shutdownRequested() {
      return shutdownRequested
    },
    get shutdownPromise() {
      return shutdownPromise
    },
    start() {
      if (shutdownRequested || !scheduler.start()) return false
      // Maintenance cannot share the execution slots: all can be awaiting approval.
      if (typeof sweepApprovals === 'function') {
        approvalSweepTimer = setInterval(runApprovalSweep, approvalSweepMs)
        approvalSweepTimer.unref?.()
      }
      return true
    },
    stop() {
      stopApprovalSweep()
      scheduler.stop()
    },
    shutdown() {
      if (shutdownPromise) return shutdownPromise
      shutdownRequested = true
      stopApprovalSweep()
      shutdownPromise = scheduler.shutdown().then(() => Promise.allSettled([...activeTicks]))
      return shutdownPromise
    },
    runOneTick() {
      if (shutdownRequested) return Promise.resolve(false)
      let tick
      tick = (async () => runTick())().finally(() => activeTicks.delete(tick))
      activeTicks.add(tick)
      return tick
    },
    async drain({ maxTicks = 1000 } = {}) {
      for (let index = 0; index < maxTicks; index += 1) {
        const didWork = await host.runOneTick()
        if (!didWork) return
      }
      throw new Error('job runtime drain exceeded max ticks')
    },
  }
  const scheduler = createJobRuntimeScheduler({
    tickMs,
    maxConcurrency,
    runOneTick: () => host.runOneTick(),
    onError,
  })

  return Object.freeze(host)
}
