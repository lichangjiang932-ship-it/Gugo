import { repeatedDeliveryAnswer, verifiedDeliveryIds } from './deliverySource.js'
import { prepareDraftBatch } from './textDraft.js'
import { deferredBuiltinSpec } from './toolDiscovery.js'
import { missingCheckStop, missingRequestedCheckRequirement, requestedCheckCommand } from './requestedProjectCheck.js'
import { isCommandExecutionTool } from './heuristics/capabilityChecks.js'
import { processOutputContinuation } from './steering.js'
import { FINAL_ANSWER_EVIDENCE_CONTRADICTION } from '../../../shared/finalAnswerAuditCodes.js'
import { currentExecutionShortStepReservation } from './executionShortStep.js'
import { finishClarification } from './runtime-completeIteration.js'
import { existingHtmlOffer } from './existingHtmlDelivery.js'
import { formatIncompleteTerminalText } from './incompleteTerminalPresentation.js'
import { modelAssistantHistoryMessage, sourceHandoffViolation } from './runtimeState.js'
import { publishContextUsage } from './runtimeContextDiagnostics.js'
import { restoreCompactionCheckpoint } from './compactionCheckpoint.js'
import { scheduleMutationVerificationRecovery } from './mutationVerificationRecovery.js'
import { verifyLightModePendingMutations } from './lightMutationDiskVerifier.js'
import { auditFinalAnswerClaims, buildFinalAnswerClaimAuditCorrection } from './finalAnswerEvidenceReview.js'
import { getTodoStatuses } from '../todoTracker.js'
import { inspectToolLoopModelResponse } from '../../core/toolLoopAdapter.js'
import { applyToolSchemaDefaults, buildAssistantToolCallsMessage, normalizeToolCalls } from '../../utils/toolCallHarness.js'
import { observeToolCalls } from '../../utils/toolProgress.js'
import { ARTIFACT_DELIVERY_GUARD_MARKER, DIRECTORY_RESUME_GUARD_MARKER, EXECUTION_EVIDENCE_GUARD_MARKER, MAX_DIRECTORY_RESUME_RETRIES, MAX_EXECUTION_EVIDENCE_RETRIES, MAX_MUTATION_VERIFICATION_RETRIES, MAX_PDF_LAYOUT_VERIFICATION_RETRIES, MAX_SOURCE_HANDOFF_RETRIES, PDF_LAYOUT_VERIFICATION_GUARD_MARKER, PDF_LAYOUT_VERIFICATION_OK, POST_MUTATION_VERIFICATION_GUARD_MARKER, PROJECT_SCOPE_TARGET, ARTIFACT_RECOVERY_PHASE_DIAGNOSE, DIRECTORY_AUTHORIZATION_WAIT_CLAIM, MAX_ARTIFACT_DELIVERY_RETRIES, MAX_DELIVERABLE_SELECTION_RETRIES } from './heuristics/constants.js'
import { buildJobToolIdempotencyKey, requestedPdfSectionLabel, scopeTextToolCallIds } from './heuristics/capabilityChecks.js'
import { commandExecutionToolLabel, hasCommandExecutionTool } from './heuristics/htmlArtifactInput.js'

/**
 * One-shot, advisory completion check: if this turn built or updated a
 * manage_todos checklist and items are still pending/in_progress, ask the model
 * to finish them or explicitly report what remains before answering.
 */
function openTodoReminder(s) {
  if (s.openTodosReminded === true || !s.job?.sessionId) return ''
  const tracked = s.taskWork?.todos()
  const statuses = tracked ? tracked.map(item => [item.content, item.status]) : getTodoStatuses(s.job.sessionId)
  if (!tracked && JSON.stringify([...statuses]) === s.todoBaselineSignature) return ''
  const open = [...statuses].filter(([, status]) => status === 'pending' || status === 'in_progress')
  if (open.length === 0) return ''
  s.openTodosReminded = true
  return [
    'Open checklist reminder:',
    `Your checklist still has ${open.length} unfinished item(s): ${open.slice(0, 8).map(([content, status]) => `${content} (${status})`).join('; ')}.`,
    'Complete them now, or mark them completed with evidence, or state plainly in the final answer which items remain undone and why. Do not claim full completion while items are open.',
  ].join(' ')
}

async function persistContinuation(s, content, steeringLeaseId, options = {}) {
  if (content) s.convo.push(modelAssistantHistoryMessage(content, s.iteration?.modelResult))
  if (options.systemContent) s.convo.push({ role: 'system', content: options.systemContent })
  if (options.extendWindow && s.iter + 1 >= s.maxIters) s.maxIters = s.iter + 2
  await s.persistTurn(options.persistOptions)
  if (steeringLeaseId && typeof s.acknowledgeSteering === 'function') {
    await s.acknowledgeSteering(steeringLeaseId)
  }
  return { kind: 'continue' }
}

async function incompleteResult(s, input) {
  const result = await s.finishIncomplete(input)
  return result.deferredForSteering
    ? { kind: 'continue' }
    : { kind: 'return', value: result }
}

async function handleDirectoryAndArtifactCompletion(s) {
  const i = s.iteration

  if (s.hasVerifiedDirectoryResolution
    && DIRECTORY_AUTHORIZATION_WAIT_CLAIM.test(String(i.content || ''))) {
    const canRetry = s.directoryResumeRetries < MAX_DIRECTORY_RESUME_RETRIES
      && s.iter + 1 < s.maxIters
    if (!canRetry) {
      return incompleteResult(s, {
        reason: 'directory_resume_not_converged', steeringLeaseId: i.steeringLeaseId,
      })
    }
    s.directoryResumeRetries += 1
    return persistContinuation(s, i.content, i.steeringLeaseId, {
      systemContent: [
        DIRECTORY_RESUME_GUARD_MARKER,
        'The requested directory grant is already verified in this checkpoint; there is no pending directory selection or authorization action.',
        'Do not ask the user to authorize, choose, or confirm that directory again.',
        'Continue the original task now with the available execution tools and obtain concrete execution and verification results before answering.',
      ].join(' '),
    })
  }
  if (s.hasRequiredArtifacts()) return null
  const offer = existingHtmlOffer(s, { answer: i.content })
  if (offer) {
    s.clearArtifactRecovery()
    return finishClarification(s, offer.question, offer)
  }
  const missing = s.missingArtifactTools()
  if (s.artifactRecoveryPhase === ARTIFACT_RECOVERY_PHASE_DIAGNOSE && s.forcedArtifactToolName) {
    if (i.content) s.convo.push(modelAssistantHistoryMessage(i.content, i.modelResult))
    s.appendForcedArtifactPrompt(s.forcedArtifactToolName)
    s.scheduleForcedArtifactAttempt(s.forcedArtifactToolName)
    return persistContinuation(s, '', i.steeringLeaseId)
  }
  const artifactRetryLimit = s.loopPolicyMode === 'light'
    ? Math.min(2, MAX_ARTIFACT_DELIVERY_RETRIES)
    : MAX_ARTIFACT_DELIVERY_RETRIES
  if (s.forcedArtifactRequestPending()) {
    s.forcedArtifactAttemptPending = false
    s.artifactDeliveryRetries += 1
    if (s.artifactDeliveryRetries >= artifactRetryLimit) {
      return incompleteResult(s, { ...s.missingArtifactBlocker(), steeringLeaseId: i.steeringLeaseId })
    }
    if (i.content) s.convo.push(modelAssistantHistoryMessage(i.content, i.modelResult))
    s.appendForcedArtifactPrompt(s.forcedArtifactToolName)
    s.scheduleForcedArtifactAttempt(s.forcedArtifactToolName)
    return persistContinuation(s, '', i.steeringLeaseId)
  }
  if (s.artifactDeliveryRetries >= artifactRetryLimit) {
    return incompleteResult(s, { ...s.missingArtifactBlocker(), steeringLeaseId: i.steeringLeaseId })
  }
  s.scheduleForcedArtifactAttempt(missing[0] || '')
  return persistContinuation(s, i.content, i.steeringLeaseId, {
    systemContent: [
      ARTIFACT_DELIVERY_GUARD_MARKER,
      'The user requested a real downloadable file, but the previous response did not create one.',
      `Call each missing artifact generator now: ${missing.join(', ')}.`,
      s.forcedArtifactToolName
        ? `The next model request will require ${s.forcedArtifactToolName}; provide valid, complete arguments.`
        : '',
      s.codeSnippetRequested
        ? 'The explicitly requested code snippet may be included, but it does not satisfy the required file delivery. Do not claim completion until the tool returns artifactId.'
        : 'Do not ask for a directory, print complete source code, provide copy/save instructions, or claim completion until the tool returns artifactId. If the tool still fails, report a concise blocker without code.',
    ].join(' '),
  })
}

async function handleExecutionVerificationCompletion(s) {
  const i = s.iteration
  if (s.loopPolicyMode !== 'light'
    && await scheduleMutationVerificationRecovery(s, { content: i.content, steeringLeaseId: i.steeringLeaseId })) {
    return { kind: 'continue' }
  }
  if (!s.hasRequiredExecutionEvidence() && !missingRequestedCheckRequirement(s)?.checkOnly) {
    const canRetry = s.executionEvidenceRetries < MAX_EXECUTION_EVIDENCE_RETRIES
      && s.iter + 1 < s.maxIters
    if (!canRetry) {
      return incompleteResult(s, {
        reason: 'execution_evidence_missing', steeringLeaseId: i.steeringLeaseId,
      })
    }
    s.executionEvidenceRetries += 1
    const missing = s.requestedMutationContract?.missing() || []
    const guidance = [
      EXECUTION_EVIDENCE_GUARD_MARKER,
      'The previous response did not establish execution evidence for the current modification target, so it was not accepted as completion.',
      `Required files without matching write evidence: ${missing.slice(0, 12).join(', ') || '(none)'}.`,
      'Continue until the requested target has concrete mutation evidence, or an inherited successful mutation has been strictly verified.',
      'If indispensable information is missing, call request_clarification instead of presenting instructions as a completed result.',
    ].join(' ')
    if (missing.length && await scheduleMutationVerificationRecovery(s, {
      mode: 'missing_target', guidance, steeringLeaseId: i.steeringLeaseId,
    })) return { kind: 'continue' }
    return persistContinuation(s, i.content, i.steeringLeaseId, { systemContent: guidance })
  }
  if (s.taskWork?.pending() || s.taskWork?.exhausted()) {
    const canRetry = !s.taskWork.exhausted() && s.mutationVerificationRetries < MAX_MUTATION_VERIFICATION_RETRIES
      && s.iter + 1 < s.maxIters && s.availableVerificationToolNames.length > 0
    if (!canRetry) return incompleteResult(s, s.taskWork.verificationStop(i.steeringLeaseId))
    s.mutationVerificationRetries += 1
    if (await scheduleMutationVerificationRecovery(s, { mode: 'diagnostic', steeringLeaseId: i.steeringLeaseId })) {
      return { kind: 'continue' }
    }
    return persistContinuation(s, i.content, i.steeringLeaseId, {
      systemContent: s.taskWork.repairPrompt(),
    })
  }
  let lightVerification = null
  const nonGitWorkspacePending = Boolean(
    s.workspaceFsBaseline && !s.workspaceGitBaseline
    && (s.pendingMutationTargets?.has(PROJECT_SCOPE_TARGET) || s.pendingDeletionTargets?.has(PROJECT_SCOPE_TARGET)),
  )
  if ((s.loopPolicyMode === 'light' || nonGitWorkspacePending) && !s.hasPendingTaskVerificationRepair?.()) {
    lightVerification = await verifyLightModePendingMutations(s, {
      allowNonGitProjectScope: nonGitWorkspacePending,
    })
  }
  if (s.hasPendingMutationVerification()) {
    const canRetry = !i.hostAnswerOnly && s.mutationVerificationRetries < MAX_MUTATION_VERIFICATION_RETRIES
      && s.iter + 1 < s.maxIters && s.availableVerificationToolNames.length > 0
    if (!canRetry) {
      return incompleteResult(s, {
        reason: 'post_mutation_verification_missing', steeringLeaseId: i.steeringLeaseId,
      })
    }
    const fsBaselineTruncated = Boolean(lightVerification?.failedTargets?.some(
      (entry) => entry?.reason === 'fs_baseline_truncated' || entry?.reason === 'fs_scan_truncated',
    ))
    s.mutationVerificationRetries += 1
    return persistContinuation(s, i.content, i.steeringLeaseId, {
      systemContent: [
        POST_MUTATION_VERIFICATION_GUARD_MARKER,
        'A local mutation succeeded, but no later verification has succeeded, so the completion claim was discarded.',
        `Pending changed targets: ${[...s.pendingMutationTargets].join(', ')}.`,
        `Pending deleted targets: ${[...s.pendingDeletionTargets].join(', ')}.`,
        fsBaselineTruncated
          ? 'Automatic non-Git workspace diff was skipped because the directory exceeded the file/depth scan bound; read back each modified file explicitly or pass expected_outputs when running shell edits.'
          : '',
        `Verify the changed state now with one of these available tools: ${s.availableVerificationToolNames.join(', ')}.`,
        'Read back each matching changed file, inspect the project diff, or run the relevant project check before answering. For deleted targets, list the complete parent directory so absence can be verified. Reading an unrelated file does not verify these targets.',
      ].filter(Boolean).join(' '),
    })
  }
  const htmlFailure = await s.validateLocalHtmlDeliveries()
  if (htmlFailure) {
    const recovery = await s.handleLocalHtmlDeliveryFailure({
      failure: htmlFailure, content: i.content, steeringLeaseId: i.steeringLeaseId,
    })
    if (!recovery.result) return { kind: 'continue' }
    return recovery.result.deferredForSteering
      ? { kind: 'continue' }
      : { kind: 'return', value: recovery.result }
  }
  s.localHtmlDeliveryRetries = 0
  if (!s.requiresPdfLayoutVerification || s.pdfLayoutVerificationObserved) return null
  const canRetry = s.pdfLayoutVerificationRetries < MAX_PDF_LAYOUT_VERIFICATION_RETRIES
    && s.iter + 1 < s.maxIters && hasCommandExecutionTool(s.activeToolSpecs)
  if (!canRetry) {
    return incompleteResult(s, {
      reason: 'pdf_layout_verification_missing', steeringLeaseId: i.steeringLeaseId,
    })
  }
  s.pdfLayoutVerificationRetries += 1
  return persistContinuation(s, i.content, i.steeringLeaseId, {
    systemContent: [
      PDF_LAYOUT_VERIFICATION_GUARD_MARKER,
      'The PDF/preview files exist, but existence and byte reads do not verify the requested page selection or visual layout.',
      requestedPdfSectionLabel(s.executionIntentText)
        ? `The authoritative requested section is ${requestedPdfSectionLabel(s.executionIntentText)}.`
        : 'Use the exact page or section named by the user.',
      'Call builtin pdf_text with verifyLayout after all writes: include expectedText, exact pages/sectionLabel, source for an existing PDF, required rectangles, and every requested preview path/page.',
      'The host must issue a receipt for the actual output bytes after parsing text and bounds and checking non-target pages/previews.',
      `Do not use browser_open_url for local file:// PDF or PNG paths; browser tools accept only http/https URLs for PDF and PNG. Use ${commandExecutionToolLabel(s.activeToolSpecs)} and the validator for local visual evidence.`,
      `The marker ${PDF_LAYOUT_VERIFICATION_OK} from an external script is supplementary output and cannot replace a host verification receipt.`,
    ].join(' '),
  })
}

function hasSingleVerifiedHtmlAmongLocalOutputs(s) {
  if (!s.requiresPersistedArtifact || s.expectedArtifactTools?.size !== 1
    || !s.expectedArtifactTools.has('create_html_app') || s.artifactIds.length < 2) return false
  const verified = s.artifactIds.filter(id => s.artifactProvenance.get(id)?.verified)
  return verified.length === 1 && s.artifactProvenance.get(verified[0]).toolName === 'create_html_app'
    && s.artifactIds.every(id => id === verified[0] || id.startsWith('local-'))
}

async function handleDeliveryAndFinalAnswer(s) {
  const i = s.iteration
  const { DELIVERABLE_SELECTION_FALLBACK_MARKER, DELIVERABLE_SELECTION_GUARD_MARKER, SOURCE_HANDOFF_GUARD_MARKER } = s.d
  if (s.needsDeliverableSelection()) {
    const uniqueBatch = verifiedDeliveryIds(s, { requireUnique: true }).length > 1
    if (uniqueBatch || s.deliverableSelectionRetries >= MAX_DELIVERABLE_SELECTION_RETRIES || hasSingleVerifiedHtmlAmongLocalOutputs(s)) {
      const fallback = s.applySafeDeliverableFallback()
      if (fallback) {
        s.convo.push({
          role: 'system',
          content: `${DELIVERABLE_SELECTION_FALLBACK_MARKER.wire} The runtime selected only the current turn's verified outputs that satisfy every required generator. Continue with one concise final answer and do not call set_deliverables again unless another artifact is created.`,
        })
        await s.persistTurn()
      } else {
        return incompleteResult(s, {
          reason: 'deliverable_selection_missing', steeringLeaseId: i.steeringLeaseId,
        })
      }
    }
    if (s.needsDeliverableSelection()) {
      s.deliverableSelectionRetries += 1
      return persistContinuation(s, i.content, i.steeringLeaseId, {
        extendWindow: true,
        systemContent: [
          DELIVERABLE_SELECTION_GUARD_MARKER.wire,
          'The previous completion was discarded because this chat turn created files without explicitly selecting its final deliverables.',
          `Current artifact IDs: ${s.artifactIds.join(', ')}.`,
          'Call set_deliverables now with only the artifact_ids that should appear in the final answer. Use an empty array only when no file should be delivered.',
          'If any later tool creates another artifact, call set_deliverables again after that tool finishes.',
        ].join(' '),
      })
    }
  }
  if (s.loopPolicyMode !== 'light'
    && s.requiresFinalAnswerEvidenceReview()
    && !s.hasCurrentFinalAnswerEvidenceReview(i.finalAnswerEvidenceReviewDigest)) {
    if (!s.prepareFinalAnswerEvidenceReview()) {
      return incompleteResult(s, {
        text: '', reason: 'final_answer_evidence_review_missing',
        steeringLeaseId: i.steeringLeaseId,
      })
    }
    return persistContinuation(s, '', i.steeringLeaseId, {
      extendWindow: true,
      persistOptions: { boundary: 'final-answer-evidence-review' },
    })
  }
  if (s.job?.origin === 'chat' && !s.explicitToolFree && typeof s.finalAnswerEvidenceSnapshot === 'function') {
    const claimAudit = auditFinalAnswerClaims(i.content, s.finalAnswerEvidenceSnapshot(), { recognizeTestGreenClaims: i.hostAnswerOnly === true })
    if (!claimAudit.ok) {
      const retries = Number(s.finalAnswerClaimAuditRetries || 0)
      if (!i.hostAnswerOnly && retries < 1 && s.iter + 1 < s.maxIters) {
        s.finalAnswerClaimAuditRetries = retries + 1
        return persistContinuation(s, i.content, i.steeringLeaseId, {
          extendWindow: false,
          systemContent: buildFinalAnswerClaimAuditCorrection(claimAudit, s.locale),
        })
      }
      if (claimAudit.hardContradiction || i.hostAnswerOnly) {
        return incompleteResult(s, {
          text: '',
          reason: 'final_answer_evidence_contradiction',
          code: FINAL_ANSWER_EVIDENCE_CONTRADICTION,
          finalAnswerAuditCodes: claimAudit.violations.map(violation => violation.code),
          missingRequirements: ['grounded_verification_evidence'],
          steeringLeaseId: i.steeringLeaseId,
        })
      }
    }
    if (claimAudit.ok && claimAudit.unmetChecks?.length) {
      // An honest status update is not a false claim, but an explicitly
      // required failing check must not become a completed turn either.
      return incompleteResult(s, {
        reason: 'task_verification_repair_pending',
        auditedPartialText: s.guardPriorOutcomeStatusText?.(i.content) ?? i.content,
        taskVerification: {
          version: 1,
          checks: claimAudit.unmetChecks.map(kind => ({
            kind, status: 'failed', code: 'VERIFICATION_FAILED', failures: 1,
          })),
        },
        steeringLeaseId: i.steeringLeaseId,
      })
    }
  }
  const b = s.budget?.snapshot?.()
  const canContinue = !(b?.maxModelCalls > 0 && b.modelCalls >= b.maxModelCalls)
  const todoReminder = s.iter + 1 < s.maxIters && canContinue ? openTodoReminder(s) : ''
  if (todoReminder) {
    return persistContinuation(s, i.content, i.steeringLeaseId, {
      extendWindow: true,
      systemContent: todoReminder,
    })
  }
  const sourceViolation = s.requiresSourceHandoffProtection ? sourceHandoffViolation(i.content) : null
  let acceptedContent = String(i.content || '')
  if (sourceViolation) {
    if (s.sourceHandoffRetries < MAX_SOURCE_HANDOFF_RETRIES) {
      s.sourceHandoffRetries += 1
      return persistContinuation(s, '', i.steeringLeaseId, {
        extendWindow: true,
        systemContent: [
          SOURCE_HANDOFF_GUARD_MARKER.wire,
          `The previous final response was withheld because it contained ${sourceViolation}.`,
          'Return one concise prose-only summary of what was actually executed, changed, and verified.',
          'Do not include fenced blocks, source code, commands for the user to run, or instructions to copy, save, rename, or convert files manually.',
        ].join(' '),
      })
    }
    acceptedContent = s.protectTerminalText(i.content)
    i.responseTextPublished = false
  }
  acceptedContent = s.guardPriorOutcomeStatusText(acceptedContent)
  if (i.hostAnswerOnly) {
    const hostNote = s.locale === 'zh' ? 'Gugo 未运行项目测试，测试交由宿主执行。'
      : 'Project tests were not run by Gugo; they are left to the host.'
    if (!acceptedContent.includes(hostNote)) acceptedContent = `${acceptedContent.trim()}\n\n${hostNote}`
  }
  if (!i.hostAnswerOnly && !i.responseTextPublished && acceptedContent && typeof s.onModelDelta === 'function') {
    await s.onModelDelta({
      text: acceptedContent, iteration: s.iter, modelName: i.modelResult?.modelName || null,
    })
  }
  const assistantMessage = modelAssistantHistoryMessage(acceptedContent, i.modelResult)
  const completion = await s.steeringController.prepareCompletion({
    text: acceptedContent, leaseId: i.steeringLeaseId,
    assistantMessage,
  })
  if (!completion.closed) return { kind: 'continue' }
  s.finalText = acceptedContent
  if (!completion.prepared) s.convo.push(assistantMessage)
  await publishContextUsage(s, { stage: 'retained' })
  try {
    const hasFinalText = Boolean(s.finalText.trim())
    await s.persistTurn(hasFinalText
      ? { final: { text: s.finalText, iterations: s.iter + 1 } }
      : {})
    s.finalCheckpointPersisted = hasFinalText
    if (!completion.prepared) await s.steeringController.acknowledge(i.steeringLeaseId)
  } catch (error) {
    await s.steeringController.release(i.steeringLeaseId)
    throw error
  }
  return { kind: 'break' }
}

async function requireRequestedCheck(s) {
  const check = missingRequestedCheckRequirement(s)
  if (!check) return null
  const { steeringLeaseId } = s.iteration
  if (s.iter + 1 >= s.maxIters || s.mutationVerificationRetries >= MAX_MUTATION_VERIFICATION_RETRIES
    || !s.availableVerificationToolNames?.some(name => name === 'run_project_check' || name === 'run_test' || isCommandExecutionTool(name))) {
    return incompleteResult(s, missingCheckStop(steeringLeaseId, check))
  }
  s.mutationVerificationRetries++
  return persistContinuation(s, '', steeringLeaseId, {
    systemContent: [POST_MUTATION_VERIFICATION_GUARD_MARKER,
      'The remaining requested check is ' + requestedCheckCommand(check) + ' at the project root.',
      check.checkOnly
        ? 'Use the existing authorized tool for this check only. Leave the source unchanged; report a failure rather than repairing the code. Do not rerun other passing checks.'
        : 'Readback is not a passing check. Use the existing authorized project check, respect any denial, and inspect failures before repairing.',
      'Only a fresh passing result can settle this requirement.',
    ].join(' '),
  })
}

async function processCompletionResponse(s) {
  for (const handler of [handleDirectoryAndArtifactCompletion, handleExecutionVerificationCompletion, requireRequestedCheck]) {
    const outcome = await handler(s)
    if (outcome) return outcome
  }
  const gate = s.taskWork?.acceptance
  if (gate?.reviewPending()) {
    const lease = s.iteration.steeringLeaseId
    if (s.iter + 1 >= s.maxIters || !gate.requestReview()) return incompleteResult(s, gate.stop(lease))
    return persistContinuation(s, '', lease, {
      systemContent: 'Review the pending subjective criteria with manage_todos.reviews. Cite a current receipt and a concrete observation for each. Repair failed items before retrying.',
    })
  }
  return handleDeliveryAndFinalAnswer(s)
}

async function finishSpentShortStep(s, truncated) {
  const reason = truncated ? 'model_output_truncated' : 'execution_evidence_missing'
  const code = truncated ? 'MODEL_OUTPUT_TRUNCATED' : 'TURN_INCOMPLETE'
  const terminal = await s.finishTerminalResult({
    text: formatIncompleteTerminalText(reason, { locale: s.locale }),
    artifactIds: s.artifactIds, iterations: s.iter + 1, recovery: s.recovery,
    incomplete: true, reason, code, retryable: false, manualRetryable: false,
  }, {
    steeringLeaseId: s.iteration.steeringLeaseId,
    finalMetadata: { code }, appendTextToConversation: false, deferForSteering: false,
  })
  return { kind: 'return', value: terminal }
}

async function scheduleModelToolCalls(s) {
  const i = s.iteration

  i.scopedToolCalls = scopeTextToolCallIds(i.rawToolCalls, {
    turnId: s.job?.id || s.step?.id,
    iteration: s.iter,
  })
  i.modelOutputInspection = inspectToolLoopModelResponse(i.modelResult)
  i.modelOutputTruncated = i.modelOutputInspection.truncated
  // Apply defaults before hooks and checkpointing. Mount only at dispatch,
  // after truncation, recovery and policy checks have admitted the call.
  const calls = normalizeToolCalls(i.scopedToolCalls, { toolSpecs: s.activeToolSpecs }).map(call => {
    const deferred = deferredBuiltinSpec(s, call.name)
    return s.normalizeArtifactReplacementCall(deferred ? applyToolSchemaDefaults(call, [deferred]) : call)
  })
  const normalized = prepareDraftBatch(s, calls)
  if (!i.modelOutputTruncated && normalized.some((call) => (
    call.argumentRepair?.kind === 'closed_truncated_json'
  ))) {
    i.modelOutputInspection = Object.freeze({
      truncated: true, reason: 'incomplete_tool_arguments', finishReason: 'truncated',
    })
    i.modelOutputTruncated = true
  }
  if (currentExecutionShortStepReservation(s) && (i.modelOutputTruncated || normalized.length === 0)) {
    return finishSpentShortStep(s, i.modelOutputTruncated)
  }
  if (!i.modelOutputTruncated && !i.publication && !currentExecutionShortStepReservation(s)) {
    const answer = repeatedDeliveryAnswer(s, normalized)
    if (answer) {
      i.content = answer
      i.modelResult = { content: answer, toolCalls: [], modelName: i.modelResult.modelName }
      i.rawToolCalls = []
      i.responseTextPublished = false
      return processCompletionResponse(s)
    }
  }
  const source = i.publication
  if (source && (normalized.length!==1 || normalized[0].name!=='create_html_app' || normalized[0].args?.html!==source.token)) {
    for (const call of normalized) call.parseError={ok:false,executed:false,code:'DELIVERY_REFERENCE_REQUIRED',
      error:'This step only accepts the supplied source reference. No action was executed.'}
  }
  s.checkpointCalls = normalized.map((call) => ({
    ...call,
    dynamicToolRegistrationId: i.dynamicToolRegistrations?.[call.name] || null,
    modelOutputTruncated: i.modelOutputTruncated,
    modelOutputTruncationReason: i.modelOutputInspection.reason,
    idempotencyKey: buildJobToolIdempotencyKey({
      jobId: s.job?.id, stepId: s.step?.id, toolCallId: call.id,
    }),
    checkpointStatus: 'pending',
    checkpointApprovalId: null,
    checkpointPolicyProvenance: null,
    checkpointHookAuthorizationProvenance: null,
  }))
  observeToolCalls(s.progressState, s.checkpointCalls)
  if (typeof s.onToolCall === 'function') {
    for (const call of s.checkpointCalls) await s.onToolCall(call)
  }
  await s.emitToolProgress('tools_scheduled')
  i.toolCalls = s.checkpointCalls
  i.checkpointContent = s.requiresSourceHandoffProtection && sourceHandoffViolation(i.content)
    ? ''
    : i.content
  const providerReplay = i.modelResult?.providerReplay
  // Signed native history is immutable. Executable calls independently carry
  // schema defaults, authorized replacement targets and later approval edits.
  const historyCalls = providerReplay ? normalizeToolCalls(i.scopedToolCalls) : i.toolCalls
  s.convo.push(buildAssistantToolCallsMessage(historyCalls, providerReplay ? i.content : i.checkpointContent, {
    reasoning: typeof i.modelResult?.reasoning === 'string' ? i.modelResult.reasoning : '',
    providerReplay,
  }))
  try {
    await s.persistTurn()
    if (i.steeringLeaseId && typeof s.acknowledgeSteering === 'function') {
      await s.acknowledgeSteering(i.steeringLeaseId)
      i.steeringLeaseId = null
    }
    i.modelMutationBatchScheduled = true
  } catch (error) {
    if (i.steeringLeaseId && typeof s.releaseSteering === 'function') {
      await s.releaseSteering(i.steeringLeaseId)
    }
    throw error
  }
  return { kind: 'next' }
}

export async function processModelResult(s) {
  const i = s.iteration
  ;({ content: i.content, toolCalls: i.rawToolCalls } = i.modelResult)
  const reservation = currentExecutionShortStepReservation(s)
  if (reservation && !i.rawToolCalls?.length) {
    const { truncated } = inspectToolLoopModelResponse(i.modelResult)
    const question = typeof i.content === 'string' ? i.content.trim() : ''
    if (!truncated && /^[^?？\r\n。！!]{2,500}[?？]$/u.test(question) && !question.includes('```')) {
      return finishClarification(s, question)
    }
    // A post-tool checkpoint can already have all execution evidence. Let the
    // normal completion gates evaluate a visible answer, never a truncated one.
    if (truncated || !question || reservation.tool !== 'checkpoint_progress') {
      return finishSpentShortStep(s, truncated)
    }
  }
  s.modelInvocation = null
  s.restoredModelInvocation = null
  s.compactionCheckpoint = restoreCompactionCheckpoint()
  const continuation = await processOutputContinuation(s)
  if (continuation) return continuation
  if (!i.rawToolCalls || i.rawToolCalls.length === 0) return processCompletionResponse(s)
  return scheduleModelToolCalls(s)
}
