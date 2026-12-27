import { activeKey } from './turnEnginePolicy.js'
import { withExistingFileEditPolicy } from '../core/existingFileEditPolicy.js'

function deferExecutionTick() {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') setImmediate(resolve)
    else setTimeout(resolve, 0)
  })
}

export function createTurnSchedulingRuntime({
  active,
  scheduling,
  leaseReleaseRetries,
  isClosing,
  acquireLease,
  runWithProjectDirectory,
  executeTurn,
}) {
  return async function scheduleTurn(context) {
    if (isClosing()) return false
    const key = activeKey(context.userId, context.sessionId, context.turnId)
    if (active.has(key) || scheduling.has(key)) return false
    scheduling.add(key)
    const scope = {
      userId: context.userId,
      sessionId: context.sessionId,
      turnId: context.turnId,
    }
    try {
      const lease = await acquireLease(scope)
      if (!lease) return false
      const releaseLease = async () => {
        try {
          await lease.release()
          leaseReleaseRetries.delete(releaseLease)
        } catch (error) {
          leaseReleaseRetries.add(releaseLease)
          throw error
        }
      }
      if (isClosing() || active.has(key)) {
        await releaseLease()
        return false
      }
      const { controller, executionLease = null } = lease
      try {
        if (executionLease) context.emitter?.bindExecutionLease?.(executionLease)
      } catch (error) {
        await releaseLease()
        throw error
      }
      const entry = {
        controller,
        executionLease,
        promise: null,
        releaseLease,
        emitter: context.emitter,
      }
      active.set(key, entry)
      const execute = () => runWithProjectDirectory({
        userId: context.userId,
        workspacePath: context.workspacePath,
        projectDirectory: context.projectDirectory,
        defaultOutputDirectory: context.defaultOutputDirectory,
      }, () => executeTurn({ ...context, executionLease }, controller.signal))
      entry.promise = deferExecutionTick()
        .then(() => context.toolsConfig?.editExistingPaths
          ? withExistingFileEditPolicy(context.editExistingBinding, execute)
          : execute())
        .finally(async () => {
          let failure = null
          let failed = false
          try {
            await context.emitter?.close?.()
          } catch (error) {
            failure = error
            failed = true
          }
          try {
            await releaseLease()
          } catch (error) {
            failure = error
            failed = true
          } finally {
            if (active.get(key) === entry) active.delete(key)
          }
          if (failed) throw failure
        })
      entry.promise.catch(() => {})
      return true
    } finally {
      scheduling.delete(key)
    }
  }
}
