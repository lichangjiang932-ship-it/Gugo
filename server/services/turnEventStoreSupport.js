// Pure error construction and small shared helpers for the turn event store.
// Kept free of database and publication imports so transaction-bearing code
// retains a single persistence responsibility.

export class TurnEventSequenceGapError extends Error {
  constructor({ userId, sessionId, turnId, expectedSequence, actualSequence } = {}) {
    super(`turn event sequence gap: expected ${expectedSequence}, received ${actualSequence}`)
    this.name = 'TurnEventSequenceGapError'
    this.code = 'TURN_EVENT_SEQUENCE_GAP'
    this.status = 409
    this.userId = userId || null
    this.sessionId = sessionId || null
    this.turnId = turnId || null
    this.expectedSequence = expectedSequence
    this.actualSequence = actualSequence
  }
}

export class TurnAlreadyTerminalError extends Error {
  constructor({ userId, sessionId, turnId, terminalType, terminalSequence } = {}) {
    super(`turn is already terminal at sequence ${terminalSequence}`)
    this.name = 'TurnAlreadyTerminalError'
    this.code = 'TURN_ALREADY_TERMINAL'
    this.status = 409
    this.userId = userId || null
    this.sessionId = sessionId || null
    this.turnId = turnId || null
    this.terminalType = terminalType || null
    this.terminalSequence = terminalSequence
  }
}

export function turnEventSequenceConflict() {
  const error = new Error('turn event sequence conflict')
  error.code = 'TURN_EVENT_SEQUENCE_CONFLICT'
  error.status = 409
  return error
}

export function turnCheckpointIdentityConflict() {
  const error = new Error('turn checkpoint identity conflict')
  error.code = 'TURN_CHECKPOINT_IDENTITY_CONFLICT'
  error.status = 409
  return error
}

export function turnEventTransactionRequired() {
  const error = new Error('caller-owned turn event transaction is required')
  error.code = 'TURN_EVENT_TRANSACTION_REQUIRED'
  error.status = 500
  error.retryable = false
  return error
}

export function turnEventSequenceInvalid() {
  const error = new Error('turn.started must be sequence 0 and all other events must follow it')
  error.code = 'TURN_EVENT_SEQUENCE_INVALID'
  error.status = 409
  error.retryable = false
  return error
}

export function boundedNumber(value, fallback, { min, max }) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < min) return fallback
  return Math.min(max, parsed)
}

export function subscriptionKey(userId, sessionId, turnId) {
  return `${userId}\u0000${sessionId}\u0000${turnId}`
}
