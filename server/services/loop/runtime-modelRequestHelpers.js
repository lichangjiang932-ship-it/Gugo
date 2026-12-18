// Request-shaping helpers for the steering/model-request phase.
// Extracted from runtime-initializeSteering.js; each helper stays pure and
// returns a new request so callers keep the original wire fingerprint intact.
import { fingerprintModelRequest } from './modelInvocationCheckpoint.js'
import { buildStreamTimeoutRecoveryGuidance, MODEL_STREAM_TIMEOUT_RECOVERY_MARKER } from '../turnStreamTimeoutRecovery.js'

export function applyTimeoutRecoveryHintToRequest(s, request, fingerprint, resolution, previousDiagnostics) {
  const recoveredFromTimeout = resolution.kind === 'retry'
    && previousDiagnostics
    && (
      previousDiagnostics.upstreamCode === 'MODEL_TIMEOUT'
      || ['idle', 'first_token'].includes(String(previousDiagnostics.timeoutPhase || '').toLowerCase())
    )
  if (!recoveredFromTimeout || !Array.isArray(request.messages)) {
    return { request, fingerprint }
  }
  const hasRecoveryHint = request.messages.some((message) => (
    message?.role === 'system'
    && typeof message.content === 'string'
    && message.content.trim().startsWith(MODEL_STREAM_TIMEOUT_RECOVERY_MARKER)
  ))
  if (hasRecoveryHint) return { request, fingerprint }
  const nextRequest = {
    ...request,
    messages: [
      ...request.messages,
      { role: 'system', content: buildStreamTimeoutRecoveryGuidance(previousDiagnostics) },
    ],
  }
  const nextFingerprint = fingerprintModelRequest(nextRequest, {
    jobId: s.job?.id,
    stepId: s.step?.id,
    iteration: s.iter,
    modelName: s.job?.modelName,
    modelProviderId: s.job?.modelProviderId,
    modelConfigRevision: s.job?.modelConfigRevision,
    attachmentIds: Array.isArray(s.job?.managedAttachments)
      ? s.job.managedAttachments.map((attachment) => attachment?.id)
      : [],
  })
  return { request: nextRequest, fingerprint: nextFingerprint }
}

export function budgetRetryRequest(modelRequest, retry) {
  if (!retry) return modelRequest
  const tool = modelRequest.tools?.length === 1 ? modelRequest.tools[0].function : null
  const draftKey = tool?.name === 'draft_text' && tool.parameters?.properties?.key?.enum?.[0]
  const text = tool?.parameters?.properties?.text
  if (draftKey && retry.compactDraft && Number.isSafeInteger(text?.maxLength)) {
    // Reduce only the proposed fragment. Reasoning and tool arguments share
    // the provider budget, which is calculated separately at dispatch.
    const maxLength = Math.ceil(text.maxLength * (retry.attempt === 1 ? 0.7 : 0.5))
    const fragment = { ...tool, parameters: { ...tool.parameters, properties: {
      ...tool.parameters.properties, text: { ...text, maxLength },
    } } }
    const focus = draftKey === 'page_body' && /opening SVG tag/iu.test(tool.description)
      ? 'Emit just the opening container and SVG tag with a viewBox. Stop at the opening tag. All shapes are separate steps.'
      : 'Use a compact implementation of this section. Defer optional details to the next section.'
    const content = 'Call draft_text now for ' + JSON.stringify(draftKey) + ' in at most ' + maxLength + ' characters. ' + focus
    return { ...modelRequest, budgetRetry: retry, tools: [{ ...modelRequest.tools[0], function: fragment }],
      messages: [...modelRequest.messages, { role: 'system', content }] }
  }
  const instruction = draftKey
    ? 'Return one draft_text call now for ' + JSON.stringify(draftKey) + '. ' + tool.description
    : 'Produce the next required output directly. Follow the original instructions and use only allowed tools.'
  const scope = retry.attempt === 1
    ? 'The previous response hit the output limit. Choose one solution and omit alternatives.'
    : 'Use the shortest complete version that meets this step. Do not repeat earlier work or simulate future steps.'
  return { ...modelRequest, budgetRetry: retry,
    messages: [...modelRequest.messages, { role: 'system', content: scope + ' ' + instruction }] }
}
