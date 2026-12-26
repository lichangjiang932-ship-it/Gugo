import { observeLoopEvent } from './context.js'
import { isSubstantiveToolCall } from '../../utils/toolCallHarness.js'
import { FAILURE_RECOVERY_MARKER, FAILURE_RECOVERY_THRESHOLD } from './heuristics/constants.js'
import { isSuccessfulToolResult } from './heuristics/capabilityChecks.js'
import { restoreFailureRecovery, shouldReflectOnFailure } from './heuristics/executionRecovery.js'
import { isCommandExecutionTool, toolNameFromSpec } from './heuristics/htmlArtifactInput.js'

function assertToolCall(call) {
  if (!call || typeof call !== 'object' || Array.isArray(call)) {
    throw new TypeError('Loop tool call must be an object')
  }
  if (!String(call.name || '').trim()) {
    throw new TypeError('Loop tool call must have a name')
  }
  return call
}

export const TOOL_HOOK_RESULT = Symbol('loop.toolHookResult')

/**
 * Register the existing process hook service as a loop event consumer.
 * @param {{
 *   loopEvents?: ReturnType<typeof import('./context.js').createLoopEvents>,
 *   dispatchHooks?: (request: unknown) => unknown,
 *   enabled?: boolean,
 *   job?: { id?: string, userId?: string } | null,
 *   step?: { id?: string } | null,
 *   approvalOrigin?: string,
 *   approvalSessionId?: string | null,
 * }} [options]
 */
export function installToolHookBridge({
  loopEvents,
  dispatchHooks,
  enabled = true,
  job = null,
  step = null,
  approvalOrigin = 'job',
  approvalSessionId = null,
} = {}) {
  if (!loopEvents || typeof loopEvents.on !== 'function') return () => {}
  if (typeof dispatchHooks !== 'function') throw new TypeError('dispatchHooks must be a function')

  const offPre = loopEvents.on('pre-tool', async (call) => {
    if (!enabled || !job?.userId) return call
    if (call.checkpointStatus === 'awaiting_approval' || call.checkpointStatus === 'executing') {
      return call
    }
    const hook = await dispatchHooks({
      userId: job.userId,
      event: 'pre_tool_use',
      tool: call.name,
      args: call.args,
      origin: approvalOrigin,
      jobId: approvalOrigin === 'chat' ? null : job.id || null,
      stepId: approvalOrigin === 'chat' ? job.id || null : step?.id || null,
      sessionId: approvalSessionId || null,
      requestId: step?.id || null,
      toolCallId: call.id,
      hookInvocationId: `loop:${job.id}:${step?.id || '-'}:${call.id}:pre_tool_use`,
    })
    return {
      ...call,
      ...(hook?.replacementArgs && typeof hook.replacementArgs === 'object'
        ? { args: hook.replacementArgs }
        : {}),
      [TOOL_HOOK_RESULT]: hook,
    }
  })
  const offPost = loopEvents.on('post-tool', async ({ call, result }) => {
    if (!enabled || !job?.userId) return
    try {
      await dispatchHooks({
        userId: job.userId,
        event: 'post_tool_use',
        tool: call.name,
        args: { input: call.args, output: result },
        sessionId: job.id || null,
        requestId: step?.id || null,
        toolCallId: call.id,
        hookInvocationId: `loop:${job.id}:${step?.id || '-'}:${call.id}:post_tool_use`,
      })
    } catch {
      // The tool outcome is already final; observer failures cannot replay it.
    }
  })

  return () => {
    offPre()
    offPost()
  }
}

function clonePreToolCall(call) {
  try {
    return structuredClone(call)
  } catch (cause) {
    const error = new TypeError('Loop tool call must be cloneable data before pre-tool dispatch', { cause })
    error.code = 'LOOP_PRE_TOOL_CALL_INVALID'
    throw error
  }
}

/** Allow plugins to replace args without taking ownership of call identity or checkpoints. */
export async function runPreTool({ loopEvents, call, context = {} } = {}) {
  const initial = assertToolCall(call)
  if (!loopEvents || typeof loopEvents.waterfall !== 'function') return initial
  const prepared = assertToolCall(await loopEvents.waterfall(
    'pre-tool',
    clonePreToolCall(initial),
    context,
  ))
  return {
    ...initial,
    args: prepared.args,
    ...(Object.hasOwn(prepared, TOOL_HOOK_RESULT)
      ? { [TOOL_HOOK_RESULT]: prepared[TOOL_HOOK_RESULT] }
      : {}),
  }
}

/** Observe an isolated immutable snapshot of the final tool outcome. */
export async function runPostTool({ loopEvents, call, result, context = {} } = {}) {
  return observeLoopEvent({
    loopEvents,
    event: 'post-tool',
    value: { call: assertToolCall(call), result },
    context,
  })
}

/** Install per-iteration failure observation and reflection prompt handlers. */
export function installToolFailureRecovery(s, iteration) {


  iteration.observeFailureRecovery = (call, result) => {
    if (isSuccessfulToolResult(result)) {
      if (isSubstantiveToolCall(call)) {
        s.failureRecovery = restoreFailureRecovery()
        s.pendingFailureRecoveryPrompt = false
      }
      return
    }
    if (!shouldReflectOnFailure(result)) return
    const tool = String(call?.name || '').trim()
    if (!tool) return
    if (s.failureRecovery.tool !== tool) {
      s.failureRecovery = { tool, count: 0, reflected: false, attempts: [] }
    }
    s.failureRecovery.count += 1
    s.failureRecovery.attempts.push({
      tool,
      code: String(result?.code || 'tool_execution_failed').slice(0, 160),
      message: [
        String(result?.error || 'Tool execution failed.'),
        result?.hint ? `Hint: ${String(result.hint)}` : '',
      ].filter(Boolean).join(' ').slice(0, 800),
    })
    s.failureRecovery.attempts = s.failureRecovery.attempts.slice(-FAILURE_RECOVERY_THRESHOLD)
    if (s.failureRecovery.count >= FAILURE_RECOVERY_THRESHOLD && !s.failureRecovery.reflected) {
      s.pendingFailureRecoveryPrompt = true
    }
  }

  iteration.appendFailureRecoveryPrompt = () => {
    if (!s.pendingFailureRecoveryPrompt || s.failureRecovery.reflected) return false
    const tried = s.failureRecovery.attempts.map((attempt, index) => (
      `${index + 1}. ${attempt.tool} failed with ${attempt.code}: ${attempt.message}`
    ))
    s.convo.push({
      role: 'system',
      content: [
        FAILURE_RECOVERY_MARKER,
        `The same tool (${s.failureRecovery.tool}) has failed ${s.failureRecovery.count} consecutive times.`,
        'Analyze the failure before making another call. Do not repeat the same method or merely vary guessed arguments.',
        'State internally what was tried, identify the likely cause from the concrete errors below, then choose a materially different strategy or report one specific blocker.',
        ...(process.platform === 'win32'
          && isCommandExecutionTool(s.failureRecovery.tool)
          && s.activeToolSpecs.some((spec) => toolNameFromSpec(spec) === 'write_file')
          ? [`For long or multiline Python on Windows, the required different strategy is: create a UTF-8 .py file with write_file, run it with ${s.failureRecovery.tool}, then verify the declared final outputs. Do not retry another long python -c command or a Unix-only pipeline.`]
          : []),
        ...tried,
      ].join('\n'),
    })
    s.failureRecovery.reflected = true
    s.pendingFailureRecoveryPrompt = false
    return true
  }
}
