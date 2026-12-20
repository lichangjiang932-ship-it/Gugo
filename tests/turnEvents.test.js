import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  TURN_EVENT_PAYLOAD_SCHEMAS,
  TURN_EVENT_TRANSPORT_VERSION,
  createTurnActivity,
  createTurnEvent,
  createTurnEventTransportEnvelope,
  canAdvanceTurnEventCursor,
  parseTurnActivity,
  parsePersistedTurnEvent,
  parseTurnEvent,
  parseTurnEventTransportEnvelope,
  parseTurnEventTransportPayload,
} from '../shared/turnEvents.js'
import { INLINE_SKILL_DEFINITION_LIMITS } from '../shared/inlineSkillDefinitions.js'
import { projectTurnEventForClient } from '../shared/turnEventProjection.js'

test('turn event protocol accepts known events and rejects protocol drift', () => {
  const event = createTurnEvent({
    id: 'e1', sessionId: 's1', turnId: 't1', sequence: 0, type: 'turn.started', createdAt: 1,
    payload: {
      model: 'test',
      locale: 'zh',
      approvalMode: 'acceptEdits',
      toolsConfig: { allowed: ['read_file', 'edit_file'], editExistingPaths: ['src/main.js'], hostVerificationHandoff: 'project_tests_by_host' },
      skillIds: ['local-writer'],
      skillDefinitions: [{
        id: 'local-writer',
        name: 'Local writer',
        description: 'Custom workflow',
        permissions: ['read'],
        systemPrompt: 'Use the custom workflow.',
      }],
    },
  })
  assert.equal(event.type, 'turn.started')
  assert.equal(event.payload.approvalMode, 'acceptEdits')
  const restoredTools = parseTurnEvent(JSON.parse(JSON.stringify(event))).payload.toolsConfig
  assert.equal(restoredTools.hostVerificationHandoff, 'project_tests_by_host')
  assert.deepEqual(restoredTools.editExistingPaths, ['src/main.js'])
  assert.throws(() => parseTurnEvent({ ...event, payload: { ...event.payload, toolsConfig: {
    ...restoredTools, allowed: ['read_file', 'edit_file', 'write_file'],
  } } }))
  assert.equal(event.payload.locale, 'zh')
  assert.equal(event.payload.skillDefinitions[0].id, 'local-writer')
  assert.throws(() => parseTurnEvent({ ...event, type: 'text' }))
  assert.throws(() => parseTurnEvent({ ...event, sequence: -1 }))
  assert.throws(() => parseTurnEvent({
    ...event,
    payload: { ...event.payload, approvalMode: 'unsafe' },
  }))
  assert.throws(() => parseTurnEvent({
    ...event,
    payload: { ...event.payload, locale: 'fr' },
  }))
  assert.equal(canAdvanceTurnEventCursor({ sequence: 2, compactedThrough: 3 }, 0), true)
  assert.equal(canAdvanceTurnEventCursor({ sequence: 4, compactedThrough: 3 }, 0), false)
})

test('approval events accept declared metadata sources while remaining compatible with legacy events', () => {
  const base = {
    sessionId: 's1', turnId: 't1', sequence: 1, type: 'approval.required', createdAt: 2,
    payload: { approvalId: 'approval-1', toolName: 'write_file', risk: 'medium' },
  }
  const declared = createTurnEvent({
    ...base,
    id: 'approval-declared',
    payload: { ...base.payload, metadataSource: 'declared' },
  })
  assert.equal(declared.payload.metadataSource, 'declared')
  assert.equal(createTurnEvent({ ...base, id: 'approval-legacy' }).payload.metadataSource, undefined)
  assert.throws(() => createTurnEvent({
    ...base,
    id: 'approval-invalid-source',
    payload: { ...base.payload, metadataSource: 'guessed' },
  }))
})

test('turn.started enforces inline prompts by UTF-8 bytes, not JavaScript string length', () => {
  const maxBytes = INLINE_SKILL_DEFINITION_LIMITS.systemPrompt.maxUtf8Bytes
  assert.throws(() => createTurnEvent({
    id: 'inline-byte-overflow', sessionId: 's1', turnId: 't1', sequence: 0,
    type: 'turn.started', createdAt: 1,
    payload: {
      skillIds: ['local-writer'],
      skillDefinitions: [{
        id: 'local-writer',
        name: 'Local writer',
        description: '',
        permissions: [],
        // Fewer JavaScript characters than the old limit, but three UTF-8
        // bytes per character make this payload exceed the durable budget.
        systemPrompt: '技'.repeat(Math.floor(maxBytes / 3) + 1),
      }],
    },
  }))
})

test('model tool readiness stays non-durable while durable argument progress contains metadata only', () => {
  const activity = createTurnActivity({
    sessionId: 's1',
    turnId: 't1',
    kind: 'tool_call_ready',
    toolName: 'write_file',
    modelName: 'test-model',
    createdAt: 2,
  })
  assert.equal(activity.toolName, 'write_file')
  assert.equal('sequence' in activity, false)
  assert.equal('id' in activity, false)
  assert.throws(() => parseTurnActivity({ ...activity, args: { path: 'secret.txt' } }))
  assert.throws(() => parseTurnActivity({ ...activity, sequence: 1 }))
  assert.throws(() => createTurnEvent({
    id: 'model-tool-ready', sessionId: 's1', turnId: 't1', sequence: 1,
    type: 'model.activity', payload: activity, createdAt: 2,
  }))
  const progress = createTurnEvent({
    id: 'model-phase-with-tool', sessionId: 's1', turnId: 't1', sequence: 1,
    type: 'model.phase',
    payload: { phase: 'tool_arguments', modelName: 'test-model', toolName: 'write_file', toolArgumentsChars: 4 },
    createdAt: 2,
  })
  assert.equal(progress.payload.toolName, 'write_file')
  assert.throws(() => parseTurnEvent({ ...progress, payload: { ...progress.payload, args: { path: 'secret.txt' } } }))
  assert.throws(() => parseTurnEvent({ ...progress, payload: { ...progress.payload, result: { ok: true } } }))
})

test('model failover events surface a bounded provider/retry fallback', () => {
  const failover = createTurnEvent({
    id: 'failover-1', sessionId: 's1', turnId: 't1', sequence: 1,
    type: 'model.failover',
    payload: { kind: 'failover', from: 'primary', to: 'backup', modelName: 'm1', attempt: 1, delayMs: 0 },
    createdAt: 2,
  })
  assert.equal(failover.payload.to, 'backup')
  assert.equal(failover.payload.modelName, 'm1')
  assert.throws(() => createTurnEvent({
    ...failover, id: 'failover-bad-kind', payload: { ...failover.payload, kind: 'recover' },
  }))
  assert.throws(() => createTurnEvent({
    ...failover, id: 'failover-drift', payload: { ...failover.payload, stack: 'private' },
  }))
})

test('turn attempt events require an explicit recovery cursor and confirmed stream prefix', () => {
  const attempt = createTurnEvent({
    id: 'attempt-2',
    sessionId: 's1',
    turnId: 't1',
    sequence: 4,
    type: 'turn.attempt',
    payload: {
      attempt: 2,
      reason: 'turn_resume',
      resetStreaming: true,
      checkpointSequence: null,
      previousStreamSequence: 3,
      assistantText: '',
      reasoningText: '',
    },
    createdAt: 5,
  })
  assert.equal(attempt.payload.checkpointSequence, null)
  const manualAttempt = createTurnEvent({
    ...attempt,
    id: 'attempt-manual',
    payload: { ...attempt.payload, manualRetry: true },
  })
  assert.equal(manualAttempt.payload.manualRetry, true)
  assert.throws(() => createTurnEvent({
    ...attempt,
    id: 'attempt-manual-false',
    payload: { ...attempt.payload, manualRetry: false },
  }))
  assert.throws(() => createTurnEvent({
    ...attempt,
    id: 'invalid-attempt',
    payload: { ...attempt.payload, assistantText: undefined },
  }))
  assert.throws(() => createTurnEvent({
    ...attempt,
    id: 'negative-checkpoint',
    payload: { ...attempt.payload, checkpointSequence: -1 },
  }))
  assert.throws(() => createTurnEvent({
    ...attempt,
    id: 'drifted-attempt',
    payload: { ...attempt.payload, unexpected: true },
  }))
})

test('turn interrupted events are strict resumable attempt boundaries', () => {
  const interrupted = createTurnEvent({
    id: 'interrupted-1',
    sessionId: 's1',
    turnId: 't1',
    sequence: 5,
    type: 'turn.interrupted',
    payload: {
      code: 'MODEL_HTTP_503',
      retryable: true,
      text: 'The completed tool results were preserved.',
      artifactIds: [],
      iterations: 2,
    },
    createdAt: 6,
  })
  assert.equal(interrupted.payload.retryable, true)
  assert.throws(() => createTurnEvent({
    ...interrupted,
    id: 'interrupted-drift',
    payload: { ...interrupted.payload, completed: true },
  }))
})

function sideEffectConfirmationEvent() {
  return {
    id: 'side-effect-confirmation', sessionId: 's1', turnId: 't1',
    sequence: 5, type: 'turn.blocked', createdAt: 6,
    payload: {
      code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', retryable: false, manualRetryable: true,
      recoveryStatus: 'dead_letter', recoveryKind: 'side_effect_outcome_unknown',
      turnId: 't1', toolCallId: 'call-1', requiresUserVerification: true,
      recoveryAction: { kind: 'confirm_side_effect' },
    },
  }
}

test('side-effect confirmation is a strict destination-free recovery action', () => {
  const event = createTurnEvent(sideEffectConfirmationEvent())
  assert.deepEqual(event.payload.recoveryAction, { kind: 'confirm_side_effect' })
  assert.deepEqual(parsePersistedTurnEvent(event), event)
  assert.deepEqual(parseTurnEventTransportPayload(createTurnEventTransportEnvelope(event)), event)
  assert.deepEqual(projectTurnEventForClient(event).payload.recoveryAction, { kind: 'confirm_side_effect' })
  assert.equal(event.payload.toolCallId, 'call-1')
  assert.equal(event.payload.requiresUserVerification, true)
  assert.equal(event.payload.retryable, false)
})

test('side-effect confirmation rejects destinations, wrong recovery kinds, missing identity and scope drift', () => {
  const event = sideEffectConfirmationEvent()
  const invalid = [
    { recoveryAction: { kind: 'confirm_side_effect', path: '/settings?tab=recovery' } },
    { recoveryAction: { kind: 'confirm_side_effect', url: 'https://example.test/' } },
    { recoveryAction: { kind: 'confirm_side_effect', href: 'javascript:alert(1)' } },
    { recoveryAction: { kind: 'confirm_side_effect', resolution: 'committed' } },
    { recoveryAction: { kind: 'open_url', url: 'https://example.test/' } },
    { recoveryAction: { kind: 'open_settings', path: 'https://example.test/' } },
    { recoveryAction: { kind: 'open_settings', path: '/settings?tab=other' } },
    { recoveryAction: { kind: 'open_settings', path: '/settings?tab=recovery', url: 'https://example.test/' } },
    { recoveryKind: 'side_effect_unknown' },
    { recoveryKind: 'model_request_outcome_unknown', modelRequestId: 'request-1' },
    { recoveryKind: undefined },
    { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN' },
    { code: 'TURN_RECOVERY_BLOCKED' },
    { modelRequestId: 'request-1' },
    { error: { code: 'MODEL_REQUEST_OUTCOME_UNKNOWN', retryable: false } },
    { error: { code: 'SIDE_EFFECT_OUTCOME_UNKNOWN', retryable: true } },
    { toolCallId: undefined },
    { toolCallId: '' },
    { toolCallId: ' ' },
    { toolCallId: 'call 1' },
    { toolCallId: ' call-1' },
    { toolCallId: 'call-1\n' },
    { toolCallId: 'call\u0000id' },
    { toolCallId: 'call\u001fid' },
    { turnId: undefined },
    { turnId: 'other-turn' },
    { turnId: ' t1' },
    { requiresUserVerification: undefined },
    { requiresUserVerification: false },
    { retryable: true },
  ]
  for (const payload of invalid) {
    const invalidEvent = { ...event, payload: { ...event.payload, ...payload } }
    assert.throws(() => parseTurnEvent(invalidEvent), JSON.stringify(payload))
    assert.throws(() => parsePersistedTurnEvent(invalidEvent), JSON.stringify(payload))
  }
})

test('persisted legacy settings actions remain readable for both side-effect formats', () => {
  const event = sideEffectConfirmationEvent()
  const recoveryAction = { kind: 'open_settings', path: '/settings?tab=recovery' }
  const legacy = {
    ...event,
    payload: { ...event.payload, recoveryAction, message: 'legacy recovery presentation' },
  }
  assert.deepEqual(parsePersistedTurnEvent(legacy).payload.recoveryAction, recoveryAction)
  const oldPayload = { ...legacy.payload }
  delete oldPayload.turnId
  delete oldPayload.toolCallId
  delete oldPayload.requiresUserVerification
  const old = parsePersistedTurnEvent({
    ...legacy, payload: { ...oldPayload, recoveryKind: 'side_effect_unknown' },
  })
  assert.deepEqual(old.payload.recoveryAction, recoveryAction)
  assert.equal(old.payload.toolCallId, undefined)
})

test('model-request unknown retains its legacy action and cannot use side-effect confirmation', () => {
  const event = sideEffectConfirmationEvent()
  const payload = {
    code: 'MODEL_REQUEST_OUTCOME_UNKNOWN',
    retryable: false, manualRetryable: true, recoveryStatus: 'dead_letter',
    recoveryKind: 'model_request_outcome_unknown', turnId: 't1',
    modelRequestId: 'request-1', requiresUserVerification: true,
    recoveryAction: { kind: 'open_settings', path: '/settings?tab=recovery' },
  }
  const model = createTurnEvent({ ...event, payload })
  assert.deepEqual(parsePersistedTurnEvent(model), model)
  assert.deepEqual(model.payload.recoveryAction, payload.recoveryAction)
  for (const fields of [{}, { toolCallId: 'call-1' }, { recoveryKind: 'side_effect_outcome_unknown', toolCallId: 'call-1' }]) {
    assert.throws(() => createTurnEvent({
      ...event,
      payload: { ...payload, ...fields, recoveryAction: { kind: 'confirm_side_effect' } },
    }))
  }
})

test('turn event transport envelope is versioned and decodes legacy SSE payloads explicitly', () => {
  const event = createTurnEvent({
    id: 'transport-event-1',
    sessionId: 'transport-session-1',
    turnId: 'transport-turn-1',
    sequence: 0,
    type: 'turn.started',
    createdAt: 1,
  })
  const envelope = createTurnEventTransportEnvelope(event)

  assert.deepEqual(envelope, {
    v: TURN_EVENT_TRANSPORT_VERSION,
    type: 'turn.event',
    event,
  })
  assert.deepEqual(parseTurnEventTransportEnvelope(envelope), envelope)
  assert.deepEqual(parseTurnEventTransportPayload(envelope), event)
  assert.deepEqual(parseTurnEventTransportPayload(event), event)
  assert.throws(() => parseTurnEventTransportPayload({ ...envelope, v: 2 }))
  assert.throws(() => parseTurnEventTransportEnvelope({ ...envelope, unexpected: true }))
})

test('new terminal events are code-only while persisted legacy copy remains readable', () => {
  const legacy = {
    id: 'legacy-cancelled',
    sessionId: 'legacy-session',
    turnId: 'legacy-turn',
    sequence: 1,
    type: 'turn.cancelled',
    payload: { reason: '用户已取消' },
    createdAt: 2,
  }

  assert.equal(parsePersistedTurnEvent(legacy).payload.reason, '用户已取消')
  assert.equal(parseTurnEventTransportPayload(legacy).payload.reason, '用户已取消')
  assert.throws(() => parseTurnEvent(legacy), /persisted legacy events/u)
  assert.throws(() => createTurnEvent(legacy), /persisted legacy events/u)
  assert.throws(() => createTurnEvent({
    ...legacy,
    id: 'cancelled-without-code',
    payload: {},
  }), /stable code/u)

  const current = createTurnEvent({
    ...legacy,
    id: 'code-only-cancelled',
    payload: { code: 'TURN_CANCELLED' },
  })
  assert.deepEqual(current.payload, { code: 'TURN_CANCELLED' })
})

test('terminal schemas reject legacy copy in payloads and v1 writes but retain replay', () => {
  const inputs = {
    'turn.interrupted': { code: 'INTERRUPTED', retryable: true },
    'turn.blocked': { code: 'BLOCKED', retryable: false, manualRetryable: true, recoveryStatus: 'dead_letter' },
    'turn.failed': { code: 'FAILED' },
    'turn.cancelled': { code: 'TURN_CANCELLED' },
    'turn.paused': { text: '', clarification: 'Choose a file' },
  }
  for (const [type, payload] of Object.entries(inputs)) {
    const schema = TURN_EVENT_PAYLOAD_SCHEMAS[type]
    assert.deepEqual(schema.parse(payload), payload)
    const legacy = {
      id: 'e', turnId: 't', sessionId: 's', sequence: 0, createdAt: 1,
      type, payload: { ...payload, reason: 'legacy copy' },
    }
    assert.deepEqual(parsePersistedTurnEvent(legacy), legacy)
    assert.equal(schema.safeParse(legacy.payload).success, false, type)
    assert.throws(() => createTurnEvent(legacy), /persisted legacy events/u)
    assert.throws(() => parseTurnEventTransportPayload({ v: 1, type: 'turn.event', event: legacy }))
  }
})

test('provider diagnostics require the matching code on the same failure record', () => {
  const code = 'MODEL_PROVIDER_STOP_REASON_ERROR'
  const reason = 'Provider declined the request.'
  const error = { code, retryable: false, reason }
  const schema = TURN_EVENT_PAYLOAD_SCHEMAS['turn.failed']
  const payload = { code, reason, error }
  const event = createTurnEvent({ id: 'e', turnId: 't', sessionId: 's', sequence: 0, type: 'turn.failed', payload })
  assert.deepEqual(parseTurnEventTransportPayload(createTurnEventTransportEnvelope(event)).payload, payload)
  for (const invalid of [
    { ...payload, code: 'OTHER' },
    { ...payload, error: { ...error, code: 'OTHER' } },
    { ...payload, reason: '<think>private</think>public' },
    { ...payload, error: { ...error, reason: ' leading space' } },
    { ...payload, error: { ...error, hint: 'legacy' } },
    { ...payload, message: 'legacy' },
  ]) {
    assert.equal(schema.safeParse(invalid).success, false)
    assert.throws(() => parseTurnEvent({ ...event, payload: invalid }))
    assert.deepEqual(parsePersistedTurnEvent({ ...event, payload: invalid }).payload, invalid)
  }
})

test('turn blocked events are strict manual-repair recovery boundaries', () => {
  const blocked = createTurnEvent({
    id: 'blocked-1',
    sessionId: 's1',
    turnId: 't1',
    sequence: 6,
    type: 'turn.blocked',
    payload: {
      code: 'TURN_PERMISSION_CONTEXT_DRIFT',
      partialText: 'I completed the safe inspection before recovery was blocked.',
      retryable: false,
      manualRetryable: true,
      recoveryStatus: 'dead_letter',
      checkpointSequence: 5,
      artifactIds: [],
      iterations: 1,
    },
    createdAt: 7,
  })
  assert.equal(blocked.payload.manualRetryable, true)
  assert.equal(blocked.payload.partialText, 'I completed the safe inspection before recovery was blocked.')
  assert.throws(() => createTurnEvent({
    ...blocked,
    id: 'blocked-auto-retry',
    payload: { ...blocked.payload, retryable: true },
  }))
  assert.throws(() => createTurnEvent({
    ...blocked,
    id: 'blocked-not-dead-letter',
    payload: { ...blocked.payload, recoveryStatus: 'retrying' },
  }))
})

test('turn paused and resumed events preserve a strict non-terminal resolution protocol', () => {
  const paused = createTurnEvent({
    id: 'paused-1',
    sessionId: 's1',
    turnId: 't1',
    sequence: 6,
    type: 'turn.paused',
    payload: {
      text: '请选择输出目录',
      clarification: {
        request_type: 'directory',
        suggested_path: 'D:\\output',
        access_mode: 'read_write',
      },
      artifactIds: [],
      iterations: 2,
    },
    createdAt: 7,
  })
  const resumed = createTurnEvent({
    id: 'resumed-1',
    sessionId: 's1',
    turnId: 't1',
    sequence: 7,
    type: 'turn.resumed',
    payload: {
      pausedSequence: paused.sequence,
      resolution: {
        type: 'directory_authorization',
        approved: true,
        path: 'D:\\output',
        access_mode: 'read_write',
        resource_type: 'directory',
        paused_sequence: paused.sequence,
      },
    },
    createdAt: 8,
  })
  assert.equal(paused.type, 'turn.paused')
  assert.equal(resumed.payload.pausedSequence, paused.sequence)
  assert.throws(() => createTurnEvent({
    ...paused,
    id: 'paused-drift',
    payload: { ...paused.payload, terminal: true },
  }))
  assert.throws(() => createTurnEvent({
    ...resumed,
    id: 'resumed-empty-resolution',
    payload: { pausedSequence: paused.sequence, resolution: {} },
  }))
  assert.throws(() => createTurnEvent({
    ...resumed,
    id: 'resumed-stale-resolution',
    payload: {
      ...resumed.payload,
      resolution: { ...resumed.payload.resolution, paused_sequence: paused.sequence - 1 },
    },
  }))
  assert.throws(() => createTurnEvent({
    ...resumed,
    id: 'resumed-invalid-mode',
    payload: {
      ...resumed.payload,
      resolution: { ...resumed.payload.resolution, access_mode: 'execute' },
    },
  }))
})

test('tool completed events use a strict structured failure payload', () => {
  const event = createTurnEvent({
    id: 'tool-failed', sessionId: 's1', turnId: 't1', sequence: 6,
    type: 'tool.completed',
    payload: {
      toolCallId: 'call-1', name: 'read_file', result: { ok: false }, artifactId: null,
      error: { code: 'UPSTREAM_503', message: 'temporarily unavailable', status: 503, retryable: true, hint: 'try later', attempts: 3 },
    },
    createdAt: 7,
  })
  assert.equal(event.payload.error.status, 503)
  assert.throws(() => createTurnEvent({
    ...event,
    id: 'tool-failed-drift',
    payload: { ...event.payload, error: { ...event.payload.error, stack: 'private stack' } },
  }))
})

test('tool completed events accept strict multi-artifact output metadata', () => {
  const event = createTurnEvent({
    id: 'tool-multi-artifact', sessionId: 's1', turnId: 't1', sequence: 7,
    type: 'tool.completed',
    payload: {
      toolCallId: 'shell-1',
      name: 'bash_exec',
      artifactId: 'pdf-1',
      artifacts: [
        { id: 'pdf-1', filename: '填写后 答题卡.pdf', type: 'pdf', url: '/api/artifacts/pdf-1' },
        { id: 'png-1', filename: '第 1 页.png', type: 'png', url: '/api/artifacts/png-1', title: '第一页' },
      ],
    },
    createdAt: 8,
  })
  assert.deepEqual(event.payload.artifacts.map((artifact) => artifact.id), ['pdf-1', 'png-1'])
  assert.throws(() => createTurnEvent({
    ...event,
    id: 'tool-multi-artifact-drift',
    payload: {
      ...event.payload,
      artifacts: [{ ...event.payload.artifacts[0], localPath: 'D:\\private\\answer.pdf' }],
    },
  }))
})

test('turn progress events require bounded structured progress', () => {
  const event = createTurnEvent({
    id: 'progress-1', sessionId: 's1', turnId: 't1', sequence: 7,
    type: 'turn.progress',
    payload: {
      completed: 2, total: 4, iteration: 3, filesChanged: 2,
      additions: 12, deletions: 5, phase: 'verify',
    },
    createdAt: 8,
  })
  assert.deepEqual(event.payload, {
    completed: 2, total: 4, iteration: 3, filesChanged: 2,
    additions: 12, deletions: 5, phase: 'verify',
  })
  assert.throws(() => createTurnEvent({ ...event, id: 'empty-progress', payload: {} }))
  assert.throws(() => createTurnEvent({ ...event, id: 'negative-progress', payload: { additions: -1 } }))
  const work = { openSteps: 2, pendingChecks: 1, nextAction: 'rerun_check' }
  assert.deepEqual(createTurnEvent({ ...event, payload: work }).payload, work)
  const switching = { nextAction: 'change_hypothesis', repairStrategy: 'compare_regressions' }
  assert.deepEqual(createTurnEvent({ ...event, payload: switching }).payload, switching)
  assert.throws(() => createTurnEvent({ ...event, payload: { ...work, repairStrategy: 'compare_regressions' } }))
  assert.throws(() => createTurnEvent({ ...event, payload: { ...switching, repairStrategy: 'untrusted instructions' } }))
  assert.throws(() => createTurnEvent({ ...event, payload: { nextAction: 'execute_some_command' } }))
  assert.throws(() => createTurnEvent({ ...event, payload: { pendingChecks: -1 } }))
  assert.throws(() => createTurnEvent({ ...event, id: 'over-complete-progress', payload: { completed: 5, total: 4 } }))
  assert.throws(() => createTurnEvent({ ...event, id: 'drifted-progress', payload: { phase: 'verify', percent: 50 } }))
})

test('turn failed events preserve structured recovery evidence without presentation copy', () => {
  const event = createTurnEvent({
    id: 'turn-failed-structured',
    sessionId: 's1',
    turnId: 't1',
    sequence: 7,
    type: 'turn.failed',
    payload: {
      code: 'MODEL_FIRST_TOKEN_TIMEOUT',
      error: {
        code: 'MODEL_FIRST_TOKEN_TIMEOUT',
        status: 504,
        retryable: true,
        attempts: 2,
        taskVerification: {
          version: 1,
          maxFailures: 3,
          consecutiveFailures: 1,
          checks: [{
            status: 'failed',
            kind: 'test',
            cwd: 'packages/core',
            commandScope: 'npm test',
            coverage: 'cwd',
            code: 'TASK_TEST_FAILED',
            failures: 1,
            requiredEpoch: 2,
            mutationTargets: ['packages/core/src/index.js'],
            diagnostic: 'index.test.js: expected 2, received 1',
          }],
        },
      },
      partialText: 'A durable partial answer',
      artifactIds: ['artifact-1'],
      iterations: 3,
    },
    createdAt: 8,
  })
  assert.equal(event.payload.code, 'MODEL_FIRST_TOKEN_TIMEOUT')
  assert.equal(event.payload.error.retryable, true)
  assert.equal(event.payload.error.taskVerification.checks[0].cwd, 'packages/core')
  assert.deepEqual(event.payload.artifactIds, ['artifact-1'])
  assert.throws(() => createTurnEvent({
    ...event,
    id: 'turn-failed-drift',
    payload: { ...event.payload, stack: 'private stack' },
  }))
  assert.throws(() => createTurnEvent({
    ...event,
    id: 'turn-failed-verification-drift',
    payload: {
      ...event.payload,
      error: {
        ...event.payload.error,
        taskVerification: {
          ...event.payload.error.taskVerification,
          checks: [{
            ...event.payload.error.taskVerification.checks[0],
            diagnostic: 'x'.repeat(1_201),
          }],
        },
      },
    },
  }))
})

test('turn event store is append-only, idempotent, ordered, and user isolated', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'yma-turn-events-'))
  const oldPath = process.env.APP_DB_PATH
  process.env.APP_DB_PATH = path.join(dir, 'test.db')
  const { closeDb, createUser, getDb } = await import('../server/db.js')
  const { upsertSession } = await import('../server/services/sessionStore.js')
  const {
    appendTurnEvent,
    listTurnEvents,
    pruneTurnEvents,
    resolveTurnSession,
    resolveTurnEventRetentionConfig,
  } = await import('../server/services/turnEventStore.js')
  try {
    createUser({ id: 'u1', email: 'turn-u1@example.com' }); createUser({ id: 'u2', email: 'turn-u2@example.com' })
    upsertSession({ id: 's1', userId: 'u1', title: 'Turn' })
    const event = createTurnEvent({ id: 'e1', sessionId: 's1', turnId: 't1', sequence: 0, type: 'turn.started', createdAt: 1 })
    appendTurnEvent({ userId: 'u1', event }); appendTurnEvent({ userId: 'u1', event })
    appendTurnEvent({ userId: 'u1', event: createTurnEvent({ id: 'e2', sessionId: 's1', turnId: 't1', sequence: 1, type: 'turn.completed', createdAt: 2 }) })
    assert.deepEqual(listTurnEvents({ userId: 'u1', sessionId: 's1', turnId: 't1' }).map((item) => item.id), ['e1', 'e2'])
    assert.deepEqual(listTurnEvents({ userId: 'u2', sessionId: 's1', turnId: 't1' }), [])
    const foundTurnSession = resolveTurnSession({ userId: 'u1', turnId: 't1' })
    assert.deepEqual(foundTurnSession, { status: 'found', sessionId: 's1' })
    assert.equal(Object.isFrozen(foundTurnSession), true)
    assert.deepEqual(resolveTurnSession({ userId: 'u2', turnId: 't1' }), { status: 'not_found' })
    assert.throws(() => resolveTurnSession({ userId: '', turnId: 't1' }), /user id is required/)
    assert.throws(() => resolveTurnSession({ userId: 'u1', turnId: '' }), /turn id is required/)

    upsertSession({ id: 'legacy-event-session', userId: 'u1', title: 'Legacy event replay' })
    appendTurnEvent({
      userId: 'u1',
      event: createTurnEvent({
        id: 'legacy-event-started',
        sessionId: 'legacy-event-session',
        turnId: 'legacy-event-turn',
        sequence: 0,
        type: 'turn.started',
        createdAt: 3,
      }),
    })
    getDb().prepare(`
      INSERT INTO turn_events
        (id, user_id, session_id, turn_id, sequence, type, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-event-cancelled',
      'u1',
      'legacy-event-session',
      'legacy-event-turn',
      1,
      'turn.cancelled',
      JSON.stringify({ reason: '用户已取消' }),
      4,
    )
    const legacyEvent = listTurnEvents({
      userId: 'u1',
      sessionId: 'legacy-event-session',
      turnId: 'legacy-event-turn',
    }).at(-1)
    assert.equal(legacyEvent.payload.reason, '用户已取消')
    assert.deepEqual(projectTurnEventForClient(legacyEvent).payload, { code: 'TURN_CANCELLED' })

    assert.throws(() => appendTurnEvent({ userId: 'u1', event: { ...event, id: 'other' } }), /conflict/)
    assert.throws(() => appendTurnEvent({
      userId: 'u1',
      event: createTurnEvent({
        id: 'after-terminal', sessionId: 's1', turnId: 't1', sequence: 2,
        type: 'assistant.delta', payload: { text: 'stale' }, createdAt: 3,
      }),
    }), (error) => error?.code === 'TURN_ALREADY_TERMINAL')

    upsertSession({ id: 'checkpoint-session', userId: 'u1', title: 'Checkpoint replay' })
    const checkpointTurnId = 'checkpoint-compaction'
    const appendCheckpointEvent = (sequence, type, payload = {}, checkpointState = null) => appendTurnEvent({
      userId: 'u1',
      event: createTurnEvent({
        id: `checkpoint-${sequence}`,
        sessionId: 'checkpoint-session',
        turnId: checkpointTurnId,
        sequence,
        type,
        payload,
        createdAt: sequence + 10,
      }),
      checkpointState,
    })
    appendCheckpointEvent(0, 'turn.started')
    appendCheckpointEvent(1, 'turn.checkpoint', { storage: 'turn_checkpoints', checkpointVersion: 1 }, { iterations: 1 })
    appendCheckpointEvent(2, 'assistant.delta', { text: 'kept' })
    appendCheckpointEvent(3, 'turn.checkpoint', { storage: 'turn_checkpoints', checkpointVersion: 1 }, { iterations: 2 })
    appendCheckpointEvent(4, 'turn.completed', { text: 'done' })
    const compactedPage = listTurnEvents({
      userId: 'u1', sessionId: 'checkpoint-session', turnId: checkpointTurnId, after: 0, limit: 1,
    })
    assert.equal(compactedPage[0].sequence, 2)
    assert.equal(compactedPage[0].compactedThrough, 3)

    assert.deepEqual(resolveTurnEventRetentionConfig({
      TURN_EVENT_RETENTION_DAYS: '7',
      TURN_EVENT_MAX_TERMINAL_TURNS_PER_USER: '25',
      TURN_EVENT_CLEANUP_INTERVAL_MS: '2000',
    }), {
      retentionMs: 7 * 86_400_000,
      maxTerminalTurnsPerUser: 25,
      cleanupIntervalMs: 2_000,
    })
    assert.equal(
      getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_turn_events_retention'").get()?.name,
      'idx_turn_events_retention',
    )

    // Sessions created by bridge/mobile flows may not have a display title yet.
    // Ownership, not presentation metadata, is the authorization boundary.
    getDb().prepare(`
      INSERT INTO sessions (token, id, user_id, title, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?)
    `).run('untitled-session', 'untitled-session', 'u1', Number.MAX_SAFE_INTEGER, 1, 1)
    const untitledEvent = createTurnEvent({
      id: 'untitled-event', sessionId: 'untitled-session', turnId: 'untitled-turn',
      sequence: 0, type: 'turn.started', createdAt: 1,
    })
    assert.equal(appendTurnEvent({ userId: 'u1', event: untitledEvent }).id, 'untitled-event')
    assert.throws(() => appendTurnEvent({
      userId: 'u2',
      event: { ...untitledEvent, id: 'untitled-cross-user', turnId: 'cross-user-turn' },
    }), /session not found/)

    upsertSession({ id: 'retention-session', userId: 'u2', title: 'Retention' })
    const add = (turnId, sequence, type, createdAt) => appendTurnEvent({
      userId: 'u2',
      event: createTurnEvent({
        id: `${turnId}-${sequence}`,
        sessionId: 'retention-session',
        turnId,
        sequence,
        type,
        createdAt,
      }),
    })
    add('stale-active', 0, 'turn.started', 100)
    add('stale-terminal', 0, 'turn.started', 200)
    add('stale-terminal', 1, 'turn.completed', 201)
    for (const [turnId, createdAt] of [['recent-1', 850], ['recent-2', 900], ['recent-3', 950]]) {
      add(turnId, 0, 'turn.started', createdAt)
      add(turnId, 1, 'turn.completed', createdAt + 1)
    }
    add('recent-active', 0, 'turn.started', 975)

    const pruned = pruneTurnEvents({
      userId: 'u2',
      now: 1_000,
      retentionMs: 500,
      maxTerminalTurnsPerUser: 2,
    })
    assert.deepEqual(pruned, { turnsDeleted: 3, eventsDeleted: 5 })
    assert.deepEqual(listTurnEvents({ userId: 'u2', sessionId: 'retention-session', turnId: 'stale-active' }), [])
    assert.deepEqual(listTurnEvents({ userId: 'u2', sessionId: 'retention-session', turnId: 'stale-terminal' }), [])
    assert.deepEqual(listTurnEvents({ userId: 'u2', sessionId: 'retention-session', turnId: 'recent-1' }), [])
    assert.equal(listTurnEvents({ userId: 'u2', sessionId: 'retention-session', turnId: 'recent-2' }).length, 2)
    assert.equal(listTurnEvents({ userId: 'u2', sessionId: 'retention-session', turnId: 'recent-3' }).length, 2)
    assert.equal(listTurnEvents({ userId: 'u2', sessionId: 'retention-session', turnId: 'recent-active' }).length, 1)

    upsertSession({ id: 's2', userId: 'u1', title: 'Second turn scope' })
    appendTurnEvent({
      userId: 'u1',
      event: createTurnEvent({
        id: 'e3', sessionId: 's2', turnId: 't1', sequence: 0,
        type: 'turn.started', createdAt: 3,
      }),
    })
    assert.deepEqual(resolveTurnSession({ userId: 'u1', turnId: 't1' }), { status: 'ambiguous' })

    upsertSession({ id: 'u2-s1', userId: 'u2', title: 'Other user turn scope' })
    appendTurnEvent({
      userId: 'u2',
      event: createTurnEvent({
        id: 'u2-e1', sessionId: 'u2-s1', turnId: 't1', sequence: 0,
        type: 'turn.started', createdAt: 4,
      }),
    })
    assert.deepEqual(
      resolveTurnSession({ userId: 'u2', turnId: 't1' }),
      { status: 'found', sessionId: 'u2-s1' },
    )
  } finally {
    closeDb()
    if (oldPath === undefined) delete process.env.APP_DB_PATH
    else process.env.APP_DB_PATH = oldPath
    rmSync(dir, { recursive: true, force: true })
  }
  assert.equal(process.env.APP_DB_PATH, oldPath)
})

test('terminal events carry bounded completion-policy diagnostics', () => {
  const base = {
    sessionId: 's1', turnId: 't1', sequence: 3, createdAt: 5,
  }
  const accepted = createTurnEvent({
    ...base,
    id: 'completion-policy-ok',
    type: 'turn.failed',
    payload: {
      code: 'TURN_INCOMPLETE',
      completionPolicies: [
        { id: 'mutation_verification', attempts: 2, limit: 2, exhausted: true },
        { id: 'local_html_delivery', attempts: 1, limit: 4, exhausted: false },
      ],
    },
  })
  assert.equal(accepted.payload.completionPolicies.length, 2)
  assert.equal(
    createTurnEvent({
      ...base,
      id: 'completion-policy-completed',
      type: 'turn.completed',
      payload: { text: 'partial', completionPolicies: [{ id: 'source_handoff', attempts: 1, limit: 1, exhausted: true }] },
    }).payload.completionPolicies.length,
    1,
  )
  for (const invalid of [
    [{ id: 'BadId', attempts: 1, limit: 1, exhausted: false }],
    [{ id: 'ok', attempts: -1, limit: 1, exhausted: false }],
    [{ id: 'ok', attempts: 1, limit: null, exhausted: false, extra: true }],
    [{ id: 'ok', attempts: 1, limit: 0, exhausted: false }],
  ]) {
    assert.throws(
      () => createTurnEvent({ ...base, id: 'completion-policy-bad', type: 'turn.failed', payload: {
        code: 'TURN_INCOMPLETE', completionPolicies: invalid,
      } }),
      `invalid completionPolicies must be rejected: ${JSON.stringify(invalid)}`,
    )
  }
})

test('the client projection preserves completion-policy diagnostics', () => {
  const event = createTurnEvent({
    id: 'completion-policy-projection',
    sessionId: 's1', turnId: 't1', sequence: 3, createdAt: 5,
    type: 'turn.failed',
    payload: {
      code: 'TURN_INCOMPLETE',
      incompleteReason: 'task_verification_repair_exhausted',
      completionPolicies: [{ id: 'mutation_verification', attempts: 2, limit: 2, exhausted: true }],
    },
  })
  const projected = projectTurnEventForClient(event)
  assert.deepEqual(
    projected.payload.completionPolicies,
    [{ id: 'mutation_verification', attempts: 2, limit: 2, exhausted: true }],
  )
})
