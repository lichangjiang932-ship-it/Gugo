import { isSuccessfulTurnCompletedEvent } from '../../shared/turnEventProjection.js'
import { HeadlessTurnError } from './headlessTurnError.js'

const STOP_EVENT_TYPES = new Set([
  'turn.completed',
  'turn.failed',
  'turn.blocked',
  'turn.cancelled',
  'turn.paused',
  'turn.interrupted',
])
const SUCCESS_EVENT_TYPES = new Set(['turn.completed'])

function completedEventSucceeded(event) {
  return isSuccessfulTurnCompletedEvent(event)
}

export function resultForLastEvent({ sessionId, turnId, lastEvent }) {
  const type = lastEvent?.type || null
  const completed = completedEventSucceeded(lastEvent)
  return {
    sessionId,
    turnId,
    status: type === 'turn.completed' && !completed
      ? 'incomplete'
      : type ? type.slice('turn.'.length) : 'unknown',
    lastEvent,
    exitCode: completed && SUCCESS_EVENT_TYPES.has(type) ? 0 : 1,
  }
}

export async function waitForHeadlessTurn(runtime, controller, recoveryOutcome) {
  const { scope } = runtime
  const { state } = controller
  while (recoveryOutcome
    && !recoveryOutcome.terminal
    && !recoveryOutcome.paused
    && recoveryOutcome.locallyActive === false
    && !STOP_EVENT_TYPES.has(state.lastEvent?.type)) {
    await runtime.wait(250)
    await controller.drainPersistedEvents()
    controller.throwCancellationError()
    if (STOP_EVENT_TYPES.has(state.lastEvent?.type)) break
    recoveryOutcome = await runtime.recoverTurn({ ...scope, authMode: runtime.authMode })
  }
  let engineWaitSettled = false
  let engineWaitError = null
  const engineWait = Promise.resolve()
    .then(() => runtime.waitForTurn(scope))
    .then(
      () => { engineWaitSettled = true },
      (error) => {
        engineWaitError = error
        engineWaitSettled = true
      },
    )
  while (!engineWaitSettled && !STOP_EVENT_TYPES.has(state.lastEvent?.type)) {
    await controller.drainPersistedEvents()
    await Promise.race([engineWait, Promise.all([...state.pendingApprovalTasks])])
    controller.throwCancellationError()
    if (engineWaitSettled || STOP_EVENT_TYPES.has(state.lastEvent?.type)) break
    await Promise.race([engineWait, runtime.wait(250)])
  }
  if (!STOP_EVENT_TYPES.has(state.lastEvent?.type)) await engineWait
  controller.throwCancellationError()
  await controller.drainPersistedEvents()
  // A successful local waiter can settle before the decision transaction and
  // its terminal event. Lease loss must still abandon an interactive prompt.
  while (!engineWaitError && !STOP_EVENT_TYPES.has(state.lastEvent?.type) && state.pendingApprovalTasks.size) {
    await Promise.all([...state.pendingApprovalTasks])
    controller.throwCancellationError()
    await controller.drainPersistedEvents()
  }
  await controller.drainPersistedEvents()
  if (!STOP_EVENT_TYPES.has(state.lastEvent?.type)) {
    // The local execution handle has settled and its writes have been drained.
    // A stale owner must not invent a durable failure, nor leave the CLI polling
    // forever. Remote-owner resume waits stay in the recovery loop above.
    if (engineWaitError) throw engineWaitError
    throw new HeadlessTurnError(
      'TURN_TERMINAL_EVENT_MISSING',
      `turn execution ended without a persisted terminal event: ${scope.turnId}`,
    )
  }
  if (state.cancellationTask) await state.cancellationTask
  controller.throwCancellationError()
  return {
    ...resultForLastEvent({
      sessionId: scope.sessionId,
      turnId: scope.turnId,
      lastEvent: state.lastEvent,
    }),
    workspace: runtime.workspace,
  }
}
