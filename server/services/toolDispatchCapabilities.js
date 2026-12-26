// @ts-check
/**
 * Host-owned dispatch table for concrete tool adapters.
 *
 * The loop kernel used to import every concrete adapter and MCP manager
 * directly from `heuristics/toolExecutor.js`. That kept replacement loops
 * coupled to host I/O modules and bypassed the kernel import ratchet. The
 * loop now receives this table as `context.tools.dispatch` and calls only
 * these named capabilities; host composition selects the concrete modules.
 *
 * The host facade supplies defaults for legacy executeServerTool callers.
 */
import { HOST_TOOL_DISPATCH_FUNCTIONS, TOOL_DISPATCH_CAPABILITY_VERSION, isDispatchCapability } from '../utils/toolDispatchContract.js'
import * as localTools from './localToolDispatch.js'
import * as artifactTools from './artifactToolDispatch.js'
import { prepareRuntimeSkillActivation } from './runtimeSkillActivation.js'
import { fetchAndExtract } from '../adapters/toolProxy.js'
import { callTool as callMcpTool } from '../mcp/mcpManager.js'
import { dispatchHooks } from './hooksService.js'
import { executeConnectorTool } from './connectorTools.js'
import { executeBrowserTool } from './browserToolExecutor.js'
import { executePreviewTool } from './previewTools.js'
import { checkpointToolReceipts } from './turnEventStore.js'
import { executeSubagentBatch } from './subagentBatchBridge.js'
import { getTurnArtifactById } from './turnArtifactStore.js'
import { killBackgroundProcess, listBackgroundProcesses, startBackgroundProcess } from './backgroundProcessStore.js'
import { publishTurnActivity } from './turnActivityBus.js'
import { readArtifactSourcePage } from './artifactSourceStore.js'
import { rewindFromToolCall } from './fileSnapshotStore.js'
import { isWebSearchReady, searchWeb } from './webSearchService.js'
import { dispatchRunCodeTool } from './runCodeRuntime.js'
import { dispatchCodexAppServerTool } from './codexAppServerTool.js'
import { inspectVisualArtifact } from './windowsVisualRenderer.js'
import { dispatchAgenticTool } from '../utils/agenticTools.js'
import { dispatchApplyPatchTool } from '../utils/applyPatch.js'
import { dispatchCodeSearchTool } from '../utils/codeSearch.js'
import { dispatchMemoryTool } from '../utils/memoryTools.js'
import { dispatchExperienceTool } from '../utils/experienceTools.js'
import { dispatchGoalTool } from '../utils/goalTools.js'
import { dispatchSkillResourceTool } from '../utils/skillResourceTools.js'
import { dispatchLspTool } from '../utils/lspTool.js'

export const TOOL_DISPATCH_CAPABILITY_ID = 'gugo.host-tool-dispatch'
export { TOOL_DISPATCH_CAPABILITY_VERSION }

/** @satisfies {Record<import('../utils/toolDispatchContract.js').DispatchName, Function>} */
const hostCapabilities = Object.freeze({
  ...localTools,
  ...artifactTools,
  prepareRuntimeSkillActivation,
  fetchAndExtract,
  callMcpTool,
  dispatchHooks,
  executeConnectorTool,
  executeBrowserTool,
  executePreviewTool,
  checkpointToolReceipts,
  executeSubagentBatch,
  getTurnArtifactById,
  startBackgroundProcess,
  listBackgroundProcesses,
  killBackgroundProcess,
  publishTurnActivity,
  readArtifactSourcePage,
  rewindFromToolCall,
  isWebSearchReady,
  searchWeb,
  dispatchRunCodeTool,
  dispatchCodexAppServerTool,
  inspectVisualArtifact,
  dispatchAgenticTool,
  dispatchApplyPatchTool,
  dispatchCodeSearchTool,
  dispatchMemoryTool,
  dispatchExperienceTool,
  dispatchGoalTool,
  dispatchSkillResourceTool,
  dispatchLspTool,
})

export { HOST_TOOL_DISPATCH_FUNCTIONS }

/** @param {Record<string, unknown>} [overrides] */
export function createHostToolDispatch(overrides = {}) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new TypeError('Host tool dispatch overrides must be a plain object')
  }
  const supplied = { ...overrides }
  for (const [name, candidate] of Object.entries(supplied)) {
    if (!Object.hasOwn(hostCapabilities, name)) {
      throw new TypeError(`Unknown host tool dispatch capability: ${name}`)
    }
    if (!isDispatchCapability(name, candidate)) {
      throw new TypeError(`Host tool dispatch capability ${name} must be a function`)
    }
  }
  return Object.freeze({
    id: TOOL_DISPATCH_CAPABILITY_ID,
    contractVersion: TOOL_DISPATCH_CAPABILITY_VERSION,
    ...hostCapabilities,
    ...supplied,
  })
}

let defaultToolDispatch = null

export function getDefaultToolDispatch() {
  defaultToolDispatch ||= createHostToolDispatch()
  return defaultToolDispatch
}
