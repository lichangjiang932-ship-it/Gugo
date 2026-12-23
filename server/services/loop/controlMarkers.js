/** Runtime controls are registry entries. Only their wire text enters model messages
 * and persisted history. Other modules retain ownership of their own markers. */
export const PRIOR_TURN_OUTCOME_MARKER = '[PRIOR TURN OUTCOME]'
const DELIVERABLE_SELECTION_GUARD_MARKER = '[FINAL DELIVERABLE SELECTION REQUIRED]'
const DELIVERABLE_SELECTION_FALLBACK_MARKER = '[FINAL DELIVERABLE SAFE FALLBACK]'
const SOURCE_HANDOFF_GUARD_MARKER = '[SOURCE HANDOFF BLOCKED]'
const LOCAL_HTML_DELIVERY_GUARD_MARKER = '[LOCAL HTML DELIVERY VALIDATION REQUIRED]'
const ARTIFACT_RECOVERY_DIAGNOSIS_MARKER = '[ARTIFACT RECOVERY DIAGNOSIS]'
const ARTIFACT_RECOVERY_FORCE_MARKER = '[ARTIFACT RECOVERY GENERATOR REQUIRED]'
const LIVE_ARTIFACT_CONTRACT_MARKER = '[LIVE ARTIFACT CONTRACT UPDATED]'
const DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER = '[DYNAMIC EXECUTION TOOL RECOVERY]'
const DYNAMIC_EXECUTION_TARGET_MARKER = '[CANONICAL LOCAL FILE CONTINUATION]'

/** Every marker currently defined under `server/`. Fenced by CONTROL_MARKER_COUNT_BASELINE. */
export const CONTROL_MARKER_REGISTRY = Object.freeze([
  Object.freeze({
    name: 'ADJACENT_ARTIFACT_REVISION_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'States that the requested revision applies to the artifact delivered in the adjacent turn.',
  }),
  Object.freeze({
    name: 'ARTIFACT_DELIVERY_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Forces a persisted artifact write instead of a chat-only answer, and drives the delivery retry budget.',
  }),
  Object.freeze({
    name: 'ARTIFACT_RECOVERY_DIAGNOSIS_MARKER',
    wire: ARTIFACT_RECOVERY_DIAGNOSIS_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Opens the diagnose phase of artifact recovery before the forced generator phase.',
  }),
  Object.freeze({
    name: 'ARTIFACT_RECOVERY_FORCE_MARKER',
    wire: ARTIFACT_RECOVERY_FORCE_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Opens the forced-generator phase of artifact recovery with a bound tool choice.',
  }),
  Object.freeze({
    name: 'ARTIFACT_SOURCE_DELIVERY_POLICY_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Restates how source files must accompany a generated artifact for the current turn.',
  }),
  Object.freeze({
    name: 'AVAILABLE_TOOL_CAPABILITIES_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Publishes the tool capabilities actually available this turn so the model stops claiming it cannot act.',
  }),
  Object.freeze({
    name: 'CONTINUATION_MARKER',
    definedIn: 'server/services/loop/steering.js',
    purpose: 'Marks a continuation prompt used when output was cut off by the token budget.',
  }),
  Object.freeze({
    name: 'DELIVERABLE_SELECTION_FALLBACK_MARKER',
    wire: DELIVERABLE_SELECTION_FALLBACK_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Announces the safe fallback taken when no deliverable could be selected.',
  }),
  Object.freeze({
    name: 'DELIVERABLE_SELECTION_GUARD_MARKER',
    wire: DELIVERABLE_SELECTION_GUARD_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Forces an explicit final-deliverable selection before the turn may complete.',
  }),
  Object.freeze({
    name: 'DIRECT_EXECUTION_REQUIRED_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Requires the model to execute instead of answering a capability challenge with prose.',
  }),
  Object.freeze({
    name: 'DIRECTORY_RESUME_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Resumes a turn that was parked waiting for directory authorization, with a bounded retry budget.',
  }),
  Object.freeze({
    name: 'DIRECTORY_REVIEW_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/directoryReview.js',
    purpose: 'Requires a representative read before the model may summarise a directory it has not inspected.',
  }),
  Object.freeze({
    name: 'DYNAMIC_EXECUTION_TARGET_MARKER',
    wire: DYNAMIC_EXECUTION_TARGET_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Re-binds a continued turn to the canonical local file target selected earlier.',
  }),
  Object.freeze({
    name: 'DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER',
    wire: DYNAMIC_EXECUTION_TOOL_RECOVERY_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Re-publishes execution tool specs that were dropped when dynamic tools were rebound.',
  }),
  Object.freeze({
    name: 'DYNAMIC_SKILL_SYSTEM_MARKER',
    definedIn: 'server/services/runtimeSkillActivationContract.js',
    purpose: 'Confirms host-side activation of a dynamically loaded skill for this turn.',
  }),
  Object.freeze({
    name: 'EXECUTION_CONVERGENCE_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Pushes a looping turn toward convergence once the round threshold is reached.',
  }),
  Object.freeze({
    name: 'EXECUTION_EVIDENCE_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Demands execution evidence before a completion claim is accepted.',
  }),
  Object.freeze({
    name: 'FAILURE_RECOVERY_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Opens the tool-failure recovery strategy once repeated failures cross the threshold.',
  }),
  Object.freeze({
    name: 'FIRST_EXECUTION_ACTION_MARKER',
    definedIn: 'server/services/loop/executionShortStep.js',
    purpose: 'Identifies first-action guidance so the following request can retire it.',
  }),
  Object.freeze({
    name: 'FINAL_ANSWER_EVIDENCE_REVIEW_MARKER',
    definedIn: 'server/services/loop/finalAnswerEvidenceReview.js',
    purpose: 'Requests an evidence review of the final answer before it is presented as complete.',
  }),
  Object.freeze({
    name: 'JOB_DIRECTORY_RESOLUTION_MARKER',
    definedIn: 'server/services/jobDirectoryAuthorization.js',
    purpose: 'Prefix of the persisted job-level directory authorization record embedded in the transcript.',
  }),
  Object.freeze({
    name: 'LIVE_ARTIFACT_CONTRACT_MARKER',
    wire: LIVE_ARTIFACT_CONTRACT_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Announces that the live-artifact contract was rewritten mid-turn.',
  }),
  Object.freeze({
    name: 'LIVE_STEERING_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/directoryReview.js',
    purpose: 'Describes how a live steering update is delivered without breaking tool pairing.',
  }),
  Object.freeze({
    name: 'EXECUTION_SHORT_STEP_MARKER',
    definedIn: 'server/services/loop/executionShortStep.js',
    purpose: 'Requests a single concrete delivery step; only the durable model checkpoint may authorize continuation.',
  }),
  Object.freeze({
    name: 'HOST_PATCH_READBACK_MARKER',
    definedIn: 'server/services/loop/hostPatchReadback.js',
    purpose: 'Advises that the named repair file matched its committed digest, without settling project tests or completion.',
  }),
  Object.freeze({
    name: 'HOST_EDIT_HANDOFF_MARKER',
    definedIn: 'server/services/loop/hostPatchReadback.js',
    purpose: 'Identifies a caller-authorized answer-only request after read-back; restores the same no-tool request recipe.',
  }),
  Object.freeze({
    name: 'LOCAL_HTML_DELIVERY_GUARD_MARKER',
    wire: LOCAL_HTML_DELIVERY_GUARD_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Requires a local HTML deliverable to pass validation before completion.',
  }),
  Object.freeze({
    name: 'MANAGED_ATTACHMENT_EXECUTION_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'States the execution contract for host-managed attachments in the current turn.',
  }),
  Object.freeze({
    name: 'MODEL_STREAM_TIMEOUT_RECOVERY_MARKER',
    definedIn: 'server/services/turnStreamTimeoutRecovery.js',
    purpose: 'Guides a checkpoint-recovered model attempt after a transient stream timeout or runaway interruption.',
  }),
  Object.freeze({
    name: 'PDF_LAYOUT_EXECUTION_CONTRACT_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'States how a PDF deliverable must be laid out and verified this turn.',
  }),
  Object.freeze({
    name: 'PDF_LAYOUT_VERIFICATION_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Requires PDF layout verification with a bounded retry budget before completion.',
  }),
  Object.freeze({
    name: 'POST_MUTATION_VERIFICATION_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Requires the model to verify its own local mutation with a bounded retry budget.',
  }),
  Object.freeze({
    name: 'PRESENTATION_RUNTIME_PROMPT_MARKER',
    definedIn: 'server/services/loop/runtime-initializeArtifactSteering.js',
    purpose: 'States the presentation authoring contract for the current turn.',
  }),
  Object.freeze({
    name: 'PRIOR_TURN_OUTCOME_MARKER',
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Carries the previous turn outcome status so a continuation does not restate it as a failure.',
  }),
  Object.freeze({
    name: 'REPEAT_CALL_GUARD_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Stops the model from re-issuing an identical tool call that already returned.',
  }),
  Object.freeze({
    name: 'RUNTIME_CAPABILITIES_MARKER',
    definedIn: 'server/services/runtimeCapabilities.js',
    purpose: 'Publishes the runtime capability block that may be replaced as capabilities change.',
  }),
  Object.freeze({
    name: 'SOURCE_HANDOFF_GUARD_MARKER',
    wire: SOURCE_HANDOFF_GUARD_MARKER,
    definedIn: 'server/services/loop/controlMarkers.js',
    purpose: 'Blocks a completion that would hand off a source file without delivering it.',
  }),
  Object.freeze({
    name: 'TASK_VERIFICATION_REPAIR_MARKER',
    definedIn: 'server/services/loop/taskVerificationRepairPresentation.js',
    purpose: 'Requests a task-verification repair round and carries its remaining budget.',
  }),
  Object.freeze({
    name: 'TOOL_FAILURE_STRATEGY_MARKER',
    definedIn: 'server/services/loop/heuristics/constants.js',
    purpose: 'Requires an explicit strategy change after the same tool failed repeatedly.',
  }),
  Object.freeze({
    name: 'TURN_RESOLUTION_MARKER',
    definedIn: 'server/services/turnResolutionRuntime.js',
    purpose: 'Prefix of the persisted turn-resolution record embedded in the transcript.',
  }),
])

/**
 * Growth fence. Adding a marker requires raising this number deliberately, so the set
 * cannot drift upward silently. Lower it when markers are genuinely removed:
 * - 2026-09-17: removed dead EXECUTION_REASONING_RECOVERY_MARKER (38 -> 37)
 * - 2026-11-27: registered MODEL_STREAM_TIMEOUT_RECOVERY_MARKER (37 -> 38)
 * - 2026-12-05: removed 2 genuinely unread write-only markers (DIRECTORY_AUTHORIZATION_REFRESH_MARKER,
 *   SKILL_TRUNCATION_MARKER; 38 -> 36; kept compaction-consumed guard prefixes intact)
 * - 2026-12-10: registered EXECUTION_SHORT_STEP_MARKER for bounded file delivery (36 -> 37)
 * - 2026-12-11: registered HOST_PATCH_READBACK_MARKER for advisory receipt reuse (37 -> 38)
 * - 2026-12-11: registered HOST_EDIT_HANDOFF_MARKER for no-tool receipt handoff (38 -> 39)
 */
export const CONTROL_MARKER_COUNT_BASELINE = 40

export const RUNTIME_CONTROLS = Object.freeze(Object.fromEntries(
  CONTROL_MARKER_REGISTRY.filter(entry => entry.wire).map(entry => [entry.name, entry]),
))

export const CONTROL_MARKER_NAMES = Object.freeze(CONTROL_MARKER_REGISTRY.map((entry) => entry.name))

const BY_NAME = new Map(CONTROL_MARKER_REGISTRY.map((entry) => [entry.name, entry]))

/** Look a registered marker up by its exported constant name. */
export function controlMarkerByName(name) {
  return BY_NAME.get(name) ?? null
}

const MARKER_NAME_PATTERN = /^[A-Z][A-Z0-9_]*_MARKER$/

/** Constant names whose value is a prefix template (e.g. `[TURN_RESOLUTION:`) rather than a full token. */
export const CONTROL_MARKER_PREFIX_NAMES = Object.freeze(['JOB_DIRECTORY_RESOLUTION_MARKER', 'TURN_RESOLUTION_MARKER'])

export function isControlMarkerName(name) {
  return typeof name === 'string' && MARKER_NAME_PATTERN.test(name)
}
