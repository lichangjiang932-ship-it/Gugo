import type { TurnEventPayload } from '../../turn-protocol.js'
const cancelled: TurnEventPayload<'turn.cancelled'> = { code: 'TURN_CANCELLED', reason: 'legacy copy' }
