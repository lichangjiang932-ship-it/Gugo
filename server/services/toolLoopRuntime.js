/**
 * Host-facing facade for the shared tool-loop runtime.
 *
 * Host composition selects the default tool dispatch table, runtime-plugin
 * binding, hook dispatch and subagent/turn runner registration here, then
 * passes them into the loop context; the loop entry itself never imports these
 * concrete host services. Heuristic helper exports remain here so existing
 * integrations do not need a flag-day change.
 */
import {
  attachVisionFeedback,
  resolveVisionFeedbackMaxBytes,
  SERVER_TOOL_SPECS,
  visionFeedbackMime,
} from './toolLoopHeuristics.js'
import {
  createToolLoop as createLoopToolLoop,
  runToolLoop as runLoopToolLoop,
  runToolsLoop as runLoopToolsLoop,
} from './loop/index.js'
import { createLoopContext, isLoopContext } from './loop/context.js'
import { loopHostServices } from './loopHostServices.js'
import {
  configureTurnLoopRunner,
  configureTurnToolSpecs,
} from './turnLoopBindingRuntime.js'
import { configureSubagentLoopRunner, runSubagentBatch } from './subagentRuntime.js'
import { registerSubagentBatchHandler } from './subagentBatchBridge.js'
import { dispatchHooks } from './hooksService.js'
import { bindRuntimePluginsToLoop } from '../plugins/pluginRegistry.js'
import { getDefaultToolDispatch } from './toolDispatchCapabilities.js'
import { getSideEffectExecutionLedger } from './sideEffectExecutionLedger.js'
import { writeToolAudit } from '../utils/audit.js'
import { readSessionToolDisclosures, writeSessionToolDisclosures } from './sessionToolDisclosureStore.js'

const sessionToolDisclosures = Object.freeze({
  read: readSessionToolDisclosures,
  write: writeSessionToolDisclosures,
})

configureTurnToolSpecs(SERVER_TOOL_SPECS)

function withHostBindings(options) {
  if (!options || typeof options !== 'object') return options
  if (isLoopContext(options)) {
    const runtime = options.runtime || {}
    const overrides = {}
    if (runtime.services !== loopHostServices) overrides.hostServices = loopHostServices
    if (!options.tools.dispatch) overrides.toolDispatch = getDefaultToolDispatch()
    // Only fill bindings the context did not set. Explicit `false` is an
    // opt-out and explicit values belong to the caller; undefined means unset.
    if (runtime.bindPlugins === undefined) overrides.bindRuntimePlugins = bindRuntimePluginsToLoop
    if (runtime.dispatchHooks === undefined) overrides.dispatchHooks = dispatchHooks
    if (runtime.getDefaultLedger === undefined) overrides.getDefaultLedger = getSideEffectExecutionLedger
    if (runtime.sessionToolDisclosures === undefined) overrides.sessionToolDisclosures = sessionToolDisclosures
    if (runtime.writeToolAudit === undefined) overrides.writeToolAudit = writeToolAudit
    if (Object.keys(overrides).length === 0) return options
    return options.withOverrides(overrides)
  }
  return {
    ...options,
    hostServices: loopHostServices,
    ...(options.toolDispatch ? {} : { toolDispatch: getDefaultToolDispatch() }),
    bindRuntimePlugins: options.bindRuntimePlugins === undefined ? bindRuntimePluginsToLoop : options.bindRuntimePlugins,
    dispatchHooks: options.dispatchHooks === undefined ? dispatchHooks : options.dispatchHooks,
    getDefaultLedger: options.getDefaultLedger === undefined ? getSideEffectExecutionLedger : options.getDefaultLedger,
    sessionToolDisclosures: options.sessionToolDisclosures === undefined ? sessionToolDisclosures : options.sessionToolDisclosures,
    writeToolAudit: options.writeToolAudit === undefined ? writeToolAudit : options.writeToolAudit,
  }
}

export function createHostLoopContext(options = {}) {
  return createLoopContext(withHostBindings(options))
}

export function runToolLoop(options = {}) {
  return runLoopToolLoop(createHostLoopContext(options))
}

export function runToolsLoop(options = {}) {
  return runLoopToolsLoop(createHostLoopContext(options))
}

export function createToolLoop(options = {}) {
  return createLoopToolLoop(createHostLoopContext(options))
}

configureSubagentLoopRunner(runToolLoop)
configureTurnLoopRunner(runToolLoop)
registerSubagentBatchHandler(/** @type {any} */ ((options) => runSubagentBatch({
  ...options,
  runToolLoop,
})))

export {
  buildJobToolIdempotencyKey,
  buildSubagentRequest,
  inheritedJobSkillIds,
  persistLocalToolArtifacts,
  scopeTextToolCallIds,
  selectJobToolSpecs,
  selectToolSpecs,
} from './toolLoopHeuristics.js'

export { SERVER_TOOL_SPECS }

export const _testing = {
  attachVisionFeedback,
  visionFeedbackMime,
  resolveVisionFeedbackMaxBytes,
}
