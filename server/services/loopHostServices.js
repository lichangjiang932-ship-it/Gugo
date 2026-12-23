import {
  formatDeniedToolResult,
  requestApproval,
  resumePersistedApproval,
  revalidateHookAuthorization,
  revalidateToolPermission,
} from './approvalGate.js'
import { callModelWithContextRecovery } from './contextCompactionRuntime.js'
import { resolveForFileTool } from './fileToolPathPolicy.js'
import { goalToolContextForTurn } from './goalPlanPrompt.js'
import { resolvePptxRepairToolCall } from './pptxRepairArguments.js'

// Only the host supplies these services. Tool implementations and external
// loop adapters must not receive authority to revalidate their own calls.
export const loopHostServices = Object.freeze({
  approvals: Object.freeze({
    formatDeniedToolResult,
    requestApproval,
    resumePersistedApproval,
    revalidateHookAuthorization,
    revalidateToolPermission,
  }),
  callModelWithContextRecovery,
  goalToolContextForTurn,
  resolveForFileTool,
  resolvePptxRepairToolCall,
})
