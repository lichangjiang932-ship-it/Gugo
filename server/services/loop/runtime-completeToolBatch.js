import { assertRuntimeStage } from './runtimeContract.js'
import { synchronizeCheckpointToolCallMessages } from './runtimeState.js'
import { resolveBatchDraft } from './textDraft.js'
import { publishContextUsage } from './runtimeContextDiagnostics.js'
import { reconcileRepairAdvice } from './taskVerificationRepairPresentation.js'
import { buildToolResultMessage, isSubstantiveToolCall, mapWithConcurrency, resolveToolResultMaxChars } from '../../utils/toolCallHarness.js'
import { recordToolProgress } from '../../utils/toolProgress.js'
import { EXECUTION_CONVERGENCE_LIGHT_ROUND_THRESHOLD, EXECUTION_CONVERGENCE_MARKER, EXECUTION_CONVERGENCE_ROUND_THRESHOLD, JOB_READ_CONCURRENCY, REPEAT_CALL_GUARD_MARKER, TOOL_FAILURE_STRATEGY_MARKER } from './heuristics/constants.js'
import { isCommandExecutionTool } from './heuristics/htmlArtifactInput.js'

/** A call that will not run still gets its completed row, like every other call. */
async function reportUnrunCall(s, call, result) {
  if (typeof s.onToolCompleted !== 'function') return
  await s.onToolCompleted({ call, executionArgs: call.args, result,
    artifactId: null, artifactIds: [], artifacts: [] })
}

async function initializeToolBatch(s, i) {
  const { getToolMetadata } = s.d
  i.pendingToolResultCount = Math.max(
    1,
    i.toolCalls.filter((call) => call.checkpointStatus !== 'completed').length,
  )
  i.toolResultMaxChars = resolveToolResultMaxChars({
    contextWindow: s.contextWindow,
    resultCount: i.pendingToolResultCount,
  })
  i.convergenceBatch = { exploratorySuccess: false, productiveSuccess: false }
  i.deferredPostBatchMessages = []
  i.deferredEphemeralToolMessages = []
  i.taskVerificationBatchId = [
    `iteration:${s.iter}`,
    ...i.toolCalls.map((call) => String(call?.id || '').trim()),
  ].join('\u0000').slice(0, 2_000)
  i.isParallelReadCall = (call) => {
    if (call.draftDependencies) return false
    // Parallel reads do not checkpoint dispatch. A recovered approval can
    // replace the original read args, so let the durable path validate and
    // persist the effective args before execution or recovery.
    if (call.checkpointStatus === 'awaiting_approval' || call.checkpointApprovalId
      || call.checkpointExecutionArgs || call.checkpointReadOnly === false
      || (call.checkpointStatus === 'executing' && call.checkpointReadOnly !== true)) return false
    const metadata = getToolMetadata(call.name, { args: call.args, userId: s.job?.userId || null })
    return metadata.executionMode === 'parallel'
      && metadata.isReadOnly === true
      && metadata.isConcurrencySafe === true
  }
  i.requiresPreExecutionSteeringCheck = (call) => {
    if (!call) return false
    const metadata = getToolMetadata(call.name, { args: call.args, userId: s.job?.userId || null })
    return isCommandExecutionTool(call) || metadata.isReadOnly !== true
  }
  // A model budget exhausted by the response that proposed this batch does not
  // cut the batch short: those calls were already decided, and the turn reports
  // that the last batch ran. Exhausting the tool budget mid-batch still stops it.
  i.shouldStopBatch = () => Boolean(
    i.noProgressReason || i.pausedByClarification || i.goalPlanBlocked || i.toolStop
    || (i.budgetExceeded && i.budgetExceeded !== i.budgetExceededByCompletedModelResponse),
  )
  i.skipRemainingCalls = async (startIndex) => {
    for (const skipped of i.toolCalls.slice(startIndex)) {
      if (skipped.checkpointStatus === 'completed') continue
      const refused = i.toolStop?.kind === 'refused'
      const skippedResult = {
        ok: false,
        code: 'tool_execution_skipped',
        error: refused
          ? (s.locale === 'zh'
            ? '未执行：用户刚拒绝了本批中较早的一次调用，本批其余调用一并跳过。先根据用户的拒绝调整方案。'
            : 'Not run: the user declined an earlier call in this batch, so the rest of the batch was skipped. Adjust the approach to that refusal first.')
          : i.toolStop?.error || i.goalPlanBlocked?.error || i.noProgressReason || i.budgetExceeded
            || (s.locale === 'zh' ? '当前轮已暂停' : 'The current round was paused.'),
        retryable: false,
        executed: false,
      }
      s.convo.push(buildToolResultMessage(skipped, skippedResult))
      Object.assign(skipped, { checkpointStatus: 'completed', checkpointResult: skippedResult })
      recordToolProgress(s.progressState, { call: skipped, succeeded: false })
      await reportUnrunCall(s, skipped, skippedResult)
    }
    // One write for the whole run of skipped calls: each is already in the
    // transcript, and nothing between them can observe a partial batch.
    await s.persistTurn()
  }
  i.supersedeRemainingCalls = async (startIndex) => {
    for (const superseded of i.toolCalls.slice(startIndex)) {
      if (superseded.checkpointStatus === 'completed') continue
      const result = {
        ok: false,
        code: 'tool_execution_superseded_by_steering',
        error: 'This unstarted tool call was skipped because newer user steering superseded the current tool-call batch.',
        retryable: false,
        superseded: true,
        executed: false,
      }
      s.convo.push(buildToolResultMessage(superseded, result, { maxChars: i.toolResultMaxChars }))
      Object.assign(superseded, {
        checkpointStatus: 'completed', checkpointResult: result, checkpointArtifactId: null,
      })
      recordToolProgress(s.progressState, { call: superseded, succeeded: false })
      await reportUnrunCall(s, superseded, result)
    }
  }
  i.claimSteeringAtToolBoundary = async (startIndex) => {
    if (startIndex >= i.toolCalls.length) return false
    const claimed = await s.steeringController.claimFresh(s.appliedSteeringIds)
    if (claimed.messages.length === 0) return false
    await i.supersedeRemainingCalls(startIndex)
    s.convo.push(...i.deferredPostBatchMessages)
    i.deferredPostBatchMessages.length = 0
    s.pendingEphemeralToolMessages.push(...i.deferredEphemeralToolMessages)
    i.deferredEphemeralToolMessages.length = 0
    s.appendSteeringMessages(claimed.messages)
    await s.steeringController.persistAndAcknowledge(claimed.leaseId)
    if (s.iter + 1 >= s.maxIters) s.maxIters = s.iter + 2
    return true
  }
  i.callIndex = 0
  i.batchSupersededBySteering = false
  i.firstPendingCallIndex = i.toolCalls.findIndex((call) => call.checkpointStatus !== 'completed')
  i.firstPendingCall = i.firstPendingCallIndex >= 0 ? i.toolCalls[i.firstPendingCallIndex] : null
  if (!i.shouldStopBatch() && i.modelMutationBatchScheduled
    && i.requiresPreExecutionSteeringCheck(i.firstPendingCall)
    && await i.claimSteeringAtToolBoundary(i.firstPendingCallIndex)) {
    i.batchSupersededBySteering = true
  }
}

function collectBatchAdvisories(s, i) {
  const batchAdvisories = []
  i.failureStrategyAdvisories = s.loopGuard.pendingAdvisories?.() || []
  for (const advisory of i.failureStrategyAdvisories) {
    batchAdvisories.push([
      TOOL_FAILURE_STRATEGY_MARKER,
      'code=' + advisory.code,
      'level=' + advisory.level,
      'tool=' + advisory.tool,
      'failures=' + advisory.count + '.',
      advisory.content,
    ].join(' '))
  }
  if (i.failureStrategyAdvisories.length > 0) s.loopGuard.commitPendingAdvisories?.()
  if (s.executionConvergenceEnabled) {
    const convergenceThreshold = s.loopPolicyMode === 'light'
      ? EXECUTION_CONVERGENCE_LIGHT_ROUND_THRESHOLD
      : EXECUTION_CONVERGENCE_ROUND_THRESHOLD
    if (i.convergenceBatch.productiveSuccess) {
      s.executionConvergence.unproductiveRounds = 0
      s.executionConvergence.interventionActive = false
      s.executionConvergence.installAttempts = []
    } else if (i.convergenceBatch.exploratorySuccess) {
      s.executionConvergence.unproductiveRounds += 1
    }
    if (!s.executionConvergence.interventionActive
      && s.executionConvergence.unproductiveRounds >= convergenceThreshold) {
      s.executionConvergence.interventions += 1
      s.executionConvergence.interventionActive = true
      batchAdvisories.push([
        EXECUTION_CONVERGENCE_MARKER,
        `${s.executionConvergence.unproductiveRounds} consecutive tool batches completed discovery or inspection work without producing the requested output.`,
        'Discovery is now considered complete. Do not create or run more inspect/probe/diagnostic scripts, repeat dependency checks, or reinstall an already attempted dependency.',
        'Immediately execute the requested mutation or artifact-generation step, declare expected_outputs for generated local files when supported, and then verify the resulting files or project state.',
        'If execution is genuinely blocked, report the single concrete command error or missing authorization; do not substitute another exploration loop.',
      ].join(' '))
    }
  }
  const repeatReminders = Array.isArray(s.pendingRepeatCallReminders) && s.pendingRepeatCallReminders.length > 0
    ? s.pendingRepeatCallReminders
    : (s.pendingRepeatCallReminder ? [s.pendingRepeatCallReminder] : [])
  for (const reminder of repeatReminders) {
    batchAdvisories.push(`${REPEAT_CALL_GUARD_MARKER} ${reminder.content}`)
  }
  s.pendingRepeatCallReminders = []
  s.pendingRepeatCallReminder = null
  if (batchAdvisories.length > 0) {
    s.convo.push({ role: 'system', content: batchAdvisories.join('\n\n') })
  }
}

// Failure streaks can be reset by a later successful read in the same segment.
// Defer only those verdicts so the recorder can still flag a repeated observation.
export async function recordParallelOutcomes(s, i, outcomes) {
  const failures = new Map()
  const scopedFailures = []
  for (const outcome of outcomes) {
    await i.recordOutcome(outcome, { persist: false })
    if (outcome.result?.ok === true && isSubstantiveToolCall(outcome.call)) {
      failures.delete(null)
      failures.delete(outcome.call.name)
    }
    if (i.noProgressCode === 'tool_scoped_no_progress_hard_limit') {
      const executedCall = outcome.executionArgs === outcome.call?.args
        ? outcome.call : { ...outcome.call, args: outcome.executionArgs }
      scopedFailures.push({ call: executedCall, noProgressReason: i.noProgressReason,
        noProgressCode: i.noProgressCode, noProgressFailure: i.noProgressFailure })
      i.noProgressReason = null
      i.noProgressCode = null
      i.noProgressFailure = null
      continue
    }
    if (i.noProgressCode !== 'tool_error_streak' && i.noProgressCode !== 'tool_no_progress_hard_limit') continue
    const key = i.noProgressCode === 'tool_error_streak' ? null : outcome.call.name
    if (!failures.has(key)) {
      failures.set(key, {
        noProgressReason: i.noProgressReason,
        noProgressCode: i.noProgressCode,
        noProgressFailure: i.noProgressFailure,
      })
    }
    i.noProgressReason = null
    i.noProgressCode = null
    i.noProgressFailure = null
  }
  // A successful sibling (even of the same tool) is not a resolution. Only
  // an exact executed success, with no subsequent failure of that operation,
  // clears the scoped hard stop before this batch commits.
  const scoped = scopedFailures.find(({ call }) => s.loopGuard.hasScopedFailure?.(call) !== false)
  if (!i.noProgressReason && scoped) {
    i.noProgressReason = scoped.noProgressReason
    i.noProgressCode = scoped.noProgressCode
    i.noProgressFailure = scoped.noProgressFailure
  }
  if (!i.noProgressReason && failures.size) Object.assign(i, failures.values().next().value)
}

export async function completeToolBatch(s) {
  assertRuntimeStage(s, 'complete-tool-batch')
  const i = s.iteration
  const { getToolMetadata } = s.d
  await initializeToolBatch(s, i)
  while (!i.batchSupersededBySteering && i.callIndex < i.toolCalls.length) {
        if (i.toolStop || i.goalPlanBlocked) {
          await i.skipRemainingCalls(i.callIndex)
          break
        }
        const call = i.toolCalls[i.callIndex]
        if (call.checkpointStatus === 'completed') {
          i.callIndex += 1
          continue
        }

        if (i.isParallelReadCall(call)) {
          const readSegment = []
          let segmentEnd = i.callIndex
          while (segmentEnd < i.toolCalls.length) {
            const candidate = i.toolCalls[segmentEnd]
            if (candidate.checkpointStatus === 'completed' || !i.isParallelReadCall(candidate)) break
            readSegment.push(candidate)
            segmentEnd += 1
          }
          const completed = new Array(readSegment.length)
          let batchFailed = false
          let batchError
          await mapWithConcurrency(
            readSegment,
            async (candidate, index) => {
              completed[index] = await i.executeOne(candidate, { durableExecution: false })
              return completed[index]
            },
            {
              concurrency: readSegment.reduce((limit, candidate) => {
                const declared = getToolMetadata(candidate.name, {
                  args: candidate.args,
                  userId: s.job?.userId || null,
                }).maxParallel
                return Number.isInteger(declared) ? Math.min(limit, declared) : limit
              }, JOB_READ_CONCURRENCY),
            },
          ).catch((error) => { batchFailed = true; batchError = error })
          const outcomes = completed.filter((outcome) => outcome !== undefined)
          const hardNoProgressOutcome = outcomes.find((outcome) => outcome.noProgressReason) || null
          await recordParallelOutcomes(s, i, outcomes)
          if (outcomes.length > 0) await s.persistTurn()
          if (batchFailed) throw batchError
          // Pre-dispatch stops take precedence over decisions made from receipts.
          if (hardNoProgressOutcome) {
            i.noProgressReason = hardNoProgressOutcome.noProgressReason
            i.noProgressCode = hardNoProgressOutcome.result?.code || 'tool_no_progress'
          }
          i.callIndex = segmentEnd
        } else {
          if (call.draftDependencies) {
            resolveBatchDraft(s, call, i.toolCalls)
            const index = s.convo.findLastIndex(message => message.role === 'assistant' && message.tool_calls?.length)
            if (index >= 0) s.convo[index] = synchronizeCheckpointToolCallMessages([s.convo[index]], [call])[0]
          }
          const outcome = await i.executeOne(call)
          await i.recordOutcome(outcome)
          i.callIndex += 1
        }

        if (i.shouldStopBatch()) {
          await i.skipRemainingCalls(i.callIndex)
          break
        }
        if (await i.claimSteeringAtToolBoundary(i.callIndex)) {
          i.batchSupersededBySteering = true
          break
        }
      }
  // The preview's observation of this batch's edits belongs to this round: wait
  // for it here, where the batch is about to hand the model its results, rather
  // than letting it arrive a round late. A panel that never answers ends on its
  // own timeout and is reported as a line the model reads.
  //
  // Awaited only when there is something to wait for: an unconditional await is
  // still a turn of the microtask queue, and the read segments in this batch are
  // ordered by exactly that.
  const previewObservation = s.previewVerification?.settle?.()
  if (previewObservation) await previewObservation
  const deferredSystemContextCount = i.deferredPostBatchMessages.length
  s.convo.push(...i.deferredPostBatchMessages)
  reconcileRepairAdvice(s.convo, s.taskWork)
  s.pendingEphemeralToolMessages.push(...i.deferredEphemeralToolMessages)
  if (deferredSystemContextCount > 0) {
    await s.persistTurn({ boundary: 'post-tool-system-context' })
  }
  await publishContextUsage(s, { stage: 'retained' })
  if (i.goalPlanBlocked || i.toolStop) return { kind: 'next' }
  collectBatchAdvisories(s, i)
  i.appendFailureRecoveryPrompt()
  return { kind: 'next' }
}
