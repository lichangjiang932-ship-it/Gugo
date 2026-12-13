import { HOST_PROJECT_TESTS_MODE, validTurnToolAllowlist } from '../../shared/turnToolAllowlist.js'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from './toolSchemaMetadata.js'

const FILE_HANDOFF_TOOL_NAMES = new Set([...BUILTIN_FILE_EDIT_TOOL_NAMES,
  'read_file', 'list_directory', 'find_files', 'grep_code', 'git_diff', 'git_status', 'search_tools', 'manage_todos'])

export function isHostVerificationToolScope(values) {
  return validTurnToolAllowlist(values) && values.includes('read_file')
    && values.some(name => BUILTIN_FILE_EDIT_TOOL_NAMES.includes(name))
    && values.every(name => FILE_HANDOFF_TOOL_NAMES.has(name))
}

export function normalizeHostVerificationHandoff(config) {
  return config?.hostVerificationHandoff === HOST_PROJECT_TESTS_MODE && isHostVerificationToolScope(config.allowed)
    ? HOST_PROJECT_TESTS_MODE : null
}
