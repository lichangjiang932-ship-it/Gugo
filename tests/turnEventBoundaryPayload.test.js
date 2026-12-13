import assert from 'node:assert/strict'
import test from 'node:test'

import { incompleteBoundaryPayload } from '../server/services/turnEventBoundaryPayload.js'

test('incompleteBoundaryPayload returns non-incomplete event types unchanged', () => {
  const payload = { ok: true, message: 'keep me' }
  assert.equal(incompleteBoundaryPayload('turn.completed', payload), payload)
})

test('incompleteBoundaryPayload strips legacy presentation fields and supplies defaults per event type', () => {
  const cancelled = incompleteBoundaryPayload('turn.cancelled', {
    message: 'legacy text',
    hint: 'legacy hint',
    reason: 'freeform prose',
    verifiedLocalFiles: ['a.js'],
  })
  assert.equal('message' in cancelled, false)
  assert.equal('hint' in cancelled, false)
  assert.equal('reason' in cancelled, false)
  assert.equal(cancelled.incompleteReason, 'turn_incomplete')
  assert.deepEqual(cancelled.missingRequirements, ['remaining_task_steps'])
  assert.equal(cancelled.nextAction, 'retry_turn')
  assert.deepEqual(cancelled.verifiedLocalFiles, ['a.js'])
  assert.deepEqual(cancelled.retainedLocalFiles, [])

  const interrupted = incompleteBoundaryPayload('turn.interrupted', {})
  assert.equal(interrupted.incompleteReason, 'model_call_interrupted')
  assert.deepEqual(interrupted.missingRequirements, ['model_response', 'remaining_task_steps'])
  assert.equal(interrupted.nextAction, 'resume_turn')

  const paused = incompleteBoundaryPayload('turn.paused', {})
  assert.equal(paused.nextAction, 'provide_input')
  assert.deepEqual(paused.missingRequirements, ['user_clarification'])
})

test('incompleteBoundaryPayload sanitizes malformed codes and enriches approval follow-up on turn.blocked', () => {
  const sanitized = incompleteBoundaryPayload('turn.failed', {
    incompleteReason: 'NOT VALID REASON!!',
    nextAction: 'bad action with spaces',
    missingRequirements: ['  req_a ', '', 'req_a', 'req_b'],
  })
  assert.equal(sanitized.incompleteReason, 'turn_incomplete')
  assert.equal(sanitized.nextAction, 'retry_turn')
  assert.deepEqual(sanitized.missingRequirements, ['req_a', 'req_b'])

  const approvalBlocked = incompleteBoundaryPayload('turn.blocked', {
    error: { code: 'APPROVAL_REQUIRED', message: 'should strip', verifiedLocalFiles: ['x.txt'] },
  })
  assert.equal(approvalBlocked.retryable, false)
  assert.equal(approvalBlocked.error.code, 'APPROVAL_REQUIRED')
  assert.equal('message' in approvalBlocked.error, false)
  assert.deepEqual(approvalBlocked.verifiedLocalFiles, ['x.txt'])
})
