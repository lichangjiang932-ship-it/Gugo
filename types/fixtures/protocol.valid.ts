import {
  createTurnEvent,
  parseTurnEvent,
  TURN_EVENT_PAYLOAD_SCHEMAS,
  createTurnEventTransportEnvelope,
  parseTurnEventTransportPayload,
  canAdvanceTurnEventCursor,
} from '../../shared/turnEvents.js'
import { createTurnActivity } from '../../shared/turnActivity.js'
import { publishTurnActivity, subscribeTurnActivities } from '../../server/services/turnActivityBus.js'
import { createTurnWebSocketFrame, validateTurnWebSocketClientFrame } from '../../shared/turnWebSocketProtocol.js'
import {
  decodeTurnWebSocketClientFrame,
  encodeTurnWebSocketEvent,
  encodeTurnWebSocketServerFrame,
} from '../../server/core/turnWebSocketFrameCodec.js'
import {
  createManagedAttachmentGovernancePort,
} from '../../server/core/managedAttachmentGovernancePort.js'
import { prepareLoopHostCapability } from '../../server/core/loopHostCapability.js'
import { normalizeApprovalDecision, resolveHeadlessApprovalDecision } from '../../server/services/headlessApprovalChannel.js'
import {
  createPhaseStateSurface,
  scopePhaseDependencies,
} from '../../server/services/loop/runtimePhaseSurface.js'
import type { PhaseDependencyPort } from '../loop-phase-surface.js'
import {
  boundedAgentEventHostDelay,
  normalizeDurableAgentEventListener,
  positiveHostInteger,
  snapshotDurableAgentEventStore,
} from '../../server/core/durableAgentEventConsumerHostSupport.js'
import type {
  DurableAgentEventStore,
  DurableAgentEventStoreSnapshot,
  LoopHostCapabilitySnapshot,
  ManagedAttachmentGovernanceAdapter,
  ManagedAttachmentGovernancePort,
} from '../kernel-ports.js'
import type {
  CreateTurnEventInput,
  TurnEvent,
  TurnEventPayload,
  TurnWebSocketClientFrame,
  TurnWebSocketServerFrame,
} from '../turn-protocol.js'

type Assert<T extends true> = T
type IsChecked<T> = 0 extends (1 & T) ? false : true
type ApprovalResult = Awaited<ReturnType<typeof resolveHeadlessApprovalDecision>>
type _DecisionIsChecked = Assert<IsChecked<ApprovalResult['decision']>>
type _OwnerIsChecked = Assert<IsChecked<ApprovalResult['decidedBy']>>
type _EventIsChecked = Assert<IsChecked<TurnEvent>>
type _EventInputIsChecked = Assert<IsChecked<Parameters<typeof createTurnEvent>[0]>>
type _FrameInputIsChecked = Assert<IsChecked<Parameters<typeof encodeTurnWebSocketServerFrame>[0]>>
type _DecodeResultIsChecked = Assert<IsChecked<ReturnType<typeof decodeTurnWebSocketClientFrame>>>
type _GovernanceAdapterIsChecked = Assert<IsChecked<Parameters<typeof createManagedAttachmentGovernancePort>[0]>>
type _GovernancePortIsChecked = Assert<IsChecked<ReturnType<typeof createManagedAttachmentGovernancePort>>>
type _LoopHostInputIsChecked = Assert<IsChecked<Parameters<typeof prepareLoopHostCapability>[0]>>
type _LoopHostResultIsChecked = Assert<IsChecked<ReturnType<typeof prepareLoopHostCapability>>>
type _PhasePortIsChecked = Assert<IsChecked<ReturnType<typeof scopePhaseDependencies<'initializeInputs'>>>>
type _PhaseSurfaceIsChecked = Assert<IsChecked<Parameters<typeof createPhaseStateSurface>[0]>>
type _DurableStoreInputIsChecked = Assert<IsChecked<Parameters<typeof snapshotDurableAgentEventStore>[0]>>
type _DurableStoreResultIsChecked = Assert<IsChecked<ReturnType<typeof snapshotDurableAgentEventStore>>>

const input: CreateTurnEventInput = {
  id: 'event-1', sessionId: 'session-1', turnId: 'turn-1', sequence: 0,
  type: 'heartbeat', payload: { at: 1 },
}
const event = createTurnEvent(input)
const stopCode = 'MODEL_PROVIDER_STOP_REASON_ERROR'
const failure: TurnEventPayload<'turn.failed'> = {
  code: stopCode, reason: 'Provider declined',
  error: { code: stopCode, reason: 'Provider declined', retryable: false },
}
createTurnEvent({ ...input, type: 'turn.failed', payload: failure })
createTurnEvent({ ...input, type: 'turn.cancelled', payload: { code: 'TURN_CANCELLED' } })
const envelope = createTurnEventTransportEnvelope(event)
const version: 1 = envelope.v
const parsed: TurnEvent = parseTurnEvent(event)
const persisted: TurnEvent = parseTurnEventTransportPayload(envelope)
const advanced: boolean = canAdvanceTurnEventCursor(parsed, -1)
const serializedEvent: string = encodeTurnWebSocketEvent(persisted)
const payload: TurnEventPayload<'assistant.delta'> = { text: 'delta' }
const validatedText: string = TURN_EVENT_PAYLOAD_SCHEMAS['assistant.delta'].parse(payload).text

const subscription = createTurnWebSocketFrame('subscribe.turn', {
  sessionId: 'session-1', turnId: 'turn-1', after: -1,
})
const after: number = subscription.after
const clientFrame: TurnWebSocketClientFrame = subscription
const ready: TurnWebSocketServerFrame = createTurnWebSocketFrame('ready')
const serializedReady: string = encodeTurnWebSocketServerFrame(ready)
const activity = createTurnActivity({
  sessionId: 'session-1', turnId: 'turn-1', kind: 'tool_output_delta',
  toolName: 'shell', stream: 'stdout', chunk: 'done',
})
encodeTurnWebSocketServerFrame(createTurnWebSocketFrame('turn.activity', { activity }))
const unsubscribe = subscribeTurnActivities({ userId: 'u', sessionId: activity.sessionId, turnId: activity.turnId }, value => {
  const kind: 'tool_call_ready' | 'tool_output_delta' = value.kind
})
const published: typeof activity = publishTurnActivity({ userId: 'u', activity })
unsubscribe()
createTurnWebSocketFrame('approval.decide', { approvalId: 'approval-1', decision: 'approve' })
const approval: Promise<{ decision: 'approve' | 'deny'; decidedBy: string }> = resolveHeadlessApprovalDecision({
  interactive: true,
  userId: 'user-1',
  approvalId: 'approval-1',
  event: { payload: { approvalId: 'approval-1', toolName: 'write_file' } },
  onApproval: async (event) => ({ decision: event?.payload.toolName ? 'approve' : 'deny' }),
  onDiagnostic: (message) => message.trim(),
})
const normalized: 'approve' | 'deny' = normalizeApprovalDecision({ decision: 'edit' })

const governanceAdapter: ManagedAttachmentGovernanceAdapter = {
  apiVersion: 1,
  id: 'fixture.governance',
  captureUserClearSnapshot: ({ userId }) => ({ userId, namespace: 'attachments' }),
  stageUserClear: () => ({
    assertStable: () => true,
    cleanup: () => true,
    rollback: () => true,
  }),
  rollbackUserClear: () => true,
  cleanupUserClear: () => true,
}
const governancePort: ManagedAttachmentGovernancePort =
  createManagedAttachmentGovernancePort(governanceAdapter)
governancePort.captureUserClearSnapshot({ userId: 'user-1' })
const governanceStage = governancePort.stageUserClear({
  userId: 'user-1', operationId: 'clear-1', expectedSnapshot: { namespace: 'attachments' },
})
governanceStage.assertStable()
governanceStage.cleanup()

const loopHostV2: LoopHostCapabilitySnapshot = prepareLoopHostCapability({ contractVersion: 2 })
const loopHostV3: LoopHostCapabilitySnapshot = prepareLoopHostCapability({
  contractVersion: 3,
  hostCapabilities: { loopBroker: 1 },
})
const loopHostApiVersion: 1 = loopHostV3.apiVersion
const loopHostAdapterVersion: 2 | 3 = loopHostV2.adapterContractVersion
const scopedInputsPort: PhaseDependencyPort<'initializeInputs'> = scopePhaseDependencies(
  'initializeInputs',
  { MAX_ITERS: 2000, getToolMetadata: () => null },
)
void scopedInputsPort.MAX_ITERS
const scopedPhaseState = createPhaseStateSurface('prepareIteration', { d: {} })
void scopedPhaseState

const durableStore: DurableAgentEventStore = {
  ensureAgentEventSubscription: () => null,
  enableAgentEventSubscription: () => null,
  disableAgentEventSubscription: () => null,
  acquireAgentEventSubscriptionLease: () => null,
  renewAgentEventSubscriptionLease: () => null,
  releaseAgentEventSubscriptionLease: () => null,
  scanAgentEventSubscription: () => null,
  acknowledgeAgentEventSubscription: () => null,
  failAgentEventSubscription: () => null,
  truncateAgentEventOutboxToSafeWatermark: () => null,
}
const durableStoreSnapshot: DurableAgentEventStoreSnapshot =
  snapshotDurableAgentEventStore(durableStore)
const durableListener = normalizeDurableAgentEventListener((entry: unknown) => entry)
const durablePositiveInteger: number = positiveHostInteger(1, 'attempt')
const durableDelay: number = boundedAgentEventHostDelay(10, 0)
durableListener(durableStoreSnapshot)

const decoded = decodeTurnWebSocketClientFrame(JSON.stringify(clientFrame))
if (decoded.ok && decoded.value.type === 'subscribe.turn') {
  const cursor: number = decoded.value.after
  canAdvanceTurnEventCursor(parsed, cursor)
} else if (!decoded.ok) {
  const code: 'INVALID_JSON' | 'VERSION_MISMATCH' | 'INVALID_FRAME' = decoded.code
  String(code)
}
const validated = validateTurnWebSocketClientFrame(JSON.parse(serializedReady) as unknown)
if (!validated.ok && validated.code === 'VERSION_MISMATCH') {
  const expected: 1 = validated.expectedVersion
  String(expected)
}
export {
  advanced,
  after,
  durableDelay,
  durablePositiveInteger,
  loopHostAdapterVersion,
  loopHostApiVersion,
  serializedEvent,
  serializedReady,
  validatedText,
  version,
}
