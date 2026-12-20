import { createTurnEvent } from '../../../shared/turnEvents.js'
createTurnEvent({ id: 'e', sessionId: 's', turnId: 't', sequence: 0, type: 'turn.failed', payload: {
  code: 'MODEL_PROVIDER_STOP_REASON_ERROR', error: { code: 'OTHER', retryable: false, reason: 'legacy copy' },
} })
