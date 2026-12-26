// @ts-check
import { COMMAND_EXECUTION_TOOL_NAMES } from '../../../utils/artifactToolPolicy.js'
import { BUILTIN_TOOL_GROUPS } from '../../../utils/toolSchemaCatalog.js'
import { FS_SHELL_TOOL_SPECS } from '../../../utils/fsShellToolSpecs.js'

export const FS_SHELL_TOOL_NAMES = new Set(
  FS_SHELL_TOOL_SPECS.map((spec) => String(spec?.function?.name || '')).filter(Boolean),
)
export const IMAGE_TOOL_NAMES = new Set(Object.keys(BUILTIN_TOOL_GROUPS.image))
export const MEDIA_TOOL_NAMES = new Set(Object.keys(BUILTIN_TOOL_GROUPS.media))
export const PDF_TOOL_NAMES = new Set(Object.keys(BUILTIN_TOOL_GROUPS.pdf))
export const BATCH_FILE_TOOL_NAMES = new Set(Object.keys(BUILTIN_TOOL_GROUPS.batchFile))
export const CODING_AGENT_TOOL_NAMES = new Set(Object.keys(BUILTIN_TOOL_GROUPS.codingAgent))
export { COMMAND_EXECUTION_TOOL_NAMES, COMMAND_OUTPUT_TOOL_NAMES, LOCAL_ARTIFACT_TOOL_NAMES } from '../../../utils/artifactToolPolicy.js'
export {
  requestedArtifactOutputDirective,
  requestedArtifactOutputDirectory,
} from '../../artifactOutputDirective.js'

/** @typedef {{function?: {name?: string}}} ToolSpec */
/** @param {ToolSpec} spec */
export function toolNameFromSpec(spec) {
  return String(spec?.function?.name || '').trim()
}

/** @param {string | {name?: string}} value */
export function isCommandExecutionTool(value) {
  const name = typeof value === 'string' ? value : value?.name
  return COMMAND_EXECUTION_TOOL_NAMES.has(String(name || '').trim())
}

/** @param {readonly ToolSpec[]} specs */
export function commandExecutionToolNames(specs) {
  return (Array.isArray(specs) ? specs : [])
    .map(toolNameFromSpec)
    .filter((name) => isCommandExecutionTool(name))
}

/** @param {readonly ToolSpec[]} specs */
export function hasCommandExecutionTool(specs) {
  return commandExecutionToolNames(specs).length > 0
}

/** @param {readonly ToolSpec[]} specs */
export function commandExecutionToolLabel(specs) {
  return commandExecutionToolNames(specs).join(' or ') || 'bash_exec or run_command'
}
