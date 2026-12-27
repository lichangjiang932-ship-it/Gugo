import { DSH_ADAPTER_TOOL_NAME } from '../utils/dshAdapterToolContract.js'
import { TOOL_OUTSIDE_ALLOWLIST, turnToolAllowed } from '../../shared/turnToolAllowlist.js'
import { CONNECTOR_TOOL_NAMES } from './connectorTools.js'
import { projectToolSpecs } from '../core/hostVerificationPolicy.js'
import { listEnabledIntegrationToolNames } from './integrationsStore.js'
import {
  getBuiltinSpec,
  getDynamicToolSpecRegistrationId,
  inheritDynamicToolSpecRegistration,
  matchesDynamicToolRegistration,
} from './toolRegistry.js'
import { getUserToolPermissions } from '../db.js'
import { isToolVisibleInPermissionMode } from '../utils/approvalPolicy.js'
import { BUILTIN_FILE_EDIT_TOOL_NAMES } from '../utils/toolSchemaMetadata.js'
import { hasConfiguredLspProvider } from './lspRuntime.js'
import { isRunCodeExecutionEnabled } from './localFileAccessService.js'
import {
  CODEX_MODELS_TOOL_NAME,
} from './codexAppServerTool.js'
import { isCodexAppServerModelCatalogAvailable } from './codexAppServerRuntime.js'
import { discoverTurnToolResources, SKILL_RESOURCE_TOOL_NAME } from './turnToolResourceDiscovery.js'
import { normalizeServerToolsConfig } from './turnToolsConfig.js'
import { connectorProvider, resolveTurnToolPolicy } from './turnToolPolicy.js'

export { resolveTurnToolPolicy } from './turnToolPolicy.js'

export {
  applyDirectoryAuthorizationToolsConfig,
  applyServerToolsConfig,
  normalizeServerToolsConfig,
  restoreDirectoryAuthorizationToolSpecs,
} from './turnToolsConfig.js'

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson)
  if (!value || typeof value !== 'object') return value
  return Object.keys(value).sort().reduce((result, key) => {
    if (value[key] !== undefined) result[key] = canonicalizeJson(value[key])
    return result
  }, {})
}

function canonicalizeToolSpec(spec) {
  return inheritDynamicToolSpecRegistration(canonicalizeJson(spec), spec)
}

function toolName(spec) {
  return String(spec?.function?.name || '')
}

// Local tools require workspace/path authority. Turn controls and standalone
// web research do not; their independent execution policies still apply.
const WORKSPACE_INDEPENDENT_CONTROL_TOOLS = new Set([
  'load_skill',
  'search_tools',
  'manage_todos',
  'draft_text',
  'read_artifact_source',
  'reflect',
  'request_clarification',
  'request_directory',
  'set_deliverables',
  'sleep_until',
])
const WORKSPACE_INDEPENDENT_CONNECTOR_TOOLS = new Set(CONNECTOR_TOOL_NAMES)
const WORKSPACE_INDEPENDENT_WEB_TOOLS = new Set(['web_search', 'fetch_url'])
const DIRECTORY_READ_TOOLS = new Set([
  'list_directory', 'find_files', 'grep_code', 'find_symbol', 'list_imports',
])
const FILE_READ_TOOLS = new Set([
  'read_file', 'image_info', 'media_probe', 'pdf_info', 'pdf_text',
  'archive_list', 'file_hash_manifest', 'inspect_visual_artifact',
])
const FILE_WRITE_TOOLS = new Set([
  ...BUILTIN_FILE_EDIT_TOOL_NAMES,
  'file_download', 'image_transform', 'pdf_transform', 'archive_create',
  'archive_extract', 'batch_rename', 'rewind_files',
])
const SHELL_TOOLS = new Set([
  'bash_exec', 'run_command', 'run_project_check', 'run_test', 'docker_exec',
  'bash_background', 'process_list', 'process_kill', 'media_transform',
])
const CODE_EXECUTION_TOOLS = new Set(['run_code'])
const GIT_READ_TOOLS = new Set(['git_status', 'git_diff', 'git_log', 'git_blame'])
const GIT_WRITE_TOOLS = new Set(['git_commit', 'git_push', 'git_rollback', 'git_write'])

function workspaceToolCapabilities(status) {
  if (status === undefined) return null
  const value = status && typeof status === 'object' ? status : {}
  const grants = (Array.isArray(value.grants) ? value.grants : []).filter((grant) => grant?.available !== false)
  const directoryGrants = grants.filter((grant) => grant?.resourceType === 'directory')
  const writableGrants = grants.filter((grant) => grant?.accessMode === 'read_write')
  const writableDirectoryGrants = directoryGrants.filter((grant) => grant?.accessMode === 'read_write')
  const trustStates = [value.workspace?.trust, ...(Array.isArray(value.trustedWorkspaces) ? value.trustedWorkspaces : [])]
    .filter((entry) => entry && typeof entry === 'object')
  const workspaceTrusted = value.workspace?.sharedTrusted === true || value.workspace?.trust?.trusted === true
  const workspaceEffective = workspaceTrusted ? value.workspace?.trust?.effective || {} : {}
  const bypass = value.bypassEnabled === true
  const allFiles = value.allFilesEnabled === true
  const localExecution = value.runtime?.localCodeExecutionEnabled === true
  const runCodeExecution = typeof value.runtime?.runCodeExecutionEnabled === 'boolean'
    ? value.runtime.runCodeExecutionEnabled
    : localExecution || workspaceEffective.shell === true
  const globalGit = trustStates.some((entry) => entry?.global?.git === true)
  const globalGitMutation = trustStates.some((entry) => entry?.global?.gitMutation === true)
  const trustedGit = trustStates.some((entry) => entry?.trusted === true && entry?.effective?.git === true)
  const trustedGitMutation = trustStates.some((entry) => entry?.trusted === true && entry?.effective?.gitMutation === true)
  const fileRead = bypass || allFiles || grants.length > 0 || workspaceEffective.fileSystem === true
  const directoryRead = bypass || allFiles || directoryGrants.length > 0 || workspaceEffective.fileSystem === true
  const fileWrite = bypass || allFiles || writableGrants.length > 0 || workspaceEffective.fileSystemWrite === true
  const shell = localExecution && (
    bypass || writableDirectoryGrants.length > 0 || workspaceEffective.shell === true
  )
  // A file grant (for example an explicitly selected source PDF) does not
  // authorize command execution in its parent directory. It does, however,
  // make command execution requestable: the model must retain the command
  // schema so it can request the missing read-write directory and then pass
  // the normal per-call approval gate. Hiding the schema made normal mode look
  // less capable than bypass and prompted models to tell users to change modes.
  const shellRequestable = localExecution && (fileRead || directoryRead || fileWrite)
  const codeExecution = runCodeExecution
  const git = (bypass && globalGit) || trustedGit
  const gitWrite = (bypass && globalGitMutation) || trustedGitMutation
  return {
    authorized: fileRead || directoryRead || fileWrite || shell || git || gitWrite,
    fileRead,
    directoryRead,
    fileWrite,
    shell,
    shellRequestable,
    codeExecution,
    git,
    gitWrite,
  }
}

function dynamicToolSpecRegistrationState(spec, { userId = null } = {}) {
  const registrationId = getDynamicToolSpecRegistrationId(spec)
  if (!registrationId) return { bound: false, current: false }
  return {
    bound: true,
    current: matchesDynamicToolRegistration(toolName(spec), registrationId, { userId }),
  }
}

function workspaceToolVisible(spec, capabilities, {
  userId = null,
  permissionMode = 'normal',
} = {}) {
  const name = toolName(spec)
  if (name === CODEX_MODELS_TOOL_NAME) return isCodexAppServerModelCatalogAvailable()
  if (CODE_EXECUTION_TOOLS.has(name)) {
    return capabilities ? capabilities.codeExecution : isRunCodeExecutionEnabled()
  }
  if (!capabilities) return true
  // A dynamic provider that deliberately replaces a local tool inherits that
  // tool's workspace boundary. Checking the local slots first prevents a
  // plugin named read_file/bash_exec/git_status from acquiring broader
  // authority merely because it owns a current dynamic registration.
  if (DIRECTORY_READ_TOOLS.has(name)) return capabilities.directoryRead
  if (FILE_READ_TOOLS.has(name)) return capabilities.fileRead
  if (FILE_WRITE_TOOLS.has(name)) return capabilities.fileWrite
  if (SHELL_TOOLS.has(name)) return capabilities.shell || capabilities.shellRequestable
  if (GIT_READ_TOOLS.has(name)) return capabilities.git
  if (GIT_WRITE_TOOLS.has(name)) return capabilities.gitWrite
  // Standalone web research retains turn, URL and approval policies without filesystem authority.
  if (WORKSPACE_INDEPENDENT_WEB_TOOLS.has(name)) return true
  if (name === SKILL_RESOURCE_TOOL_NAME) return true
  // Non-local dynamic capability providers and connected apps own their own
  // capability and approval boundaries; workspace grants are unrelated.
  const dynamicState = dynamicToolSpecRegistrationState(spec, { userId })
  if (dynamicState.current || WORKSPACE_INDEPENDENT_CONNECTOR_TOOLS.has(name)) return true
  if (!capabilities.authorized) {
    // Plan mode without a workspace grant has exactly one useful capability:
    // ask the user to authorize a directory. Keeping any other schema visible
    // would imply access the runtime does not have.
    if (permissionMode === 'plan') return name === 'request_directory'
    return WORKSPACE_INDEPENDENT_CONTROL_TOOLS.has(name)
  }
  return true
}

function userToolOverrides(userId, provided) {
  if (provided && typeof provided === 'object' && !Array.isArray(provided)) return provided
  if (!userId) return {}
  try {
    return getUserToolPermissions(userId)
  } catch {
    return {}
  }
}

function emitToolDecision(onDecision, decision) {
  if (typeof onDecision !== 'function') return
  try {
    onDecision(decision)
  } catch {
    // Diagnostics are advisory and must never block tool discovery.
  }
}

function serializeToolPolicy(policy) {
  return {
    legacyFullCatalog: policy.legacyFullCatalog === true,
    localTask: policy.localTask === true,
    includeWeb: policy.includeWeb === true,
    includeBrowser: policy.includeBrowser === true,
    includeMcp: policy.includeMcp === true,
    includeAllConnectors: policy.includeAllConnectors === true,
    includeRuntimePlugins: policy.includeRuntimePlugins === true,
    ...(policy.includeDshAdapter === true ? { includeDshAdapter: true } : {}),
    connectorProviders: [...(policy.connectorProviders || [])].sort(),
    artifactKinds: [...(policy.artifactKinds || [])].sort(),
    includeGit: policy.includeGit === true,
    includeDocker: policy.includeDocker === true,
    includeWait: policy.includeWait === true,
  }
}

function intentToolVisible(name, policy, spec) {
  if (policy.legacyFullCatalog || policy.historicalTools?.has(name)) return true
  if (name.startsWith('browser_')) return policy.includeBrowser === true
  const provider = connectorProvider(name)
  if (provider) {
    return policy.includeAllConnectors === true || policy.connectorProviders?.has(provider) === true
  }
  if (name.startsWith('mcp__')) return policy.explicitMcp === true
  if (name === DSH_ADAPTER_TOOL_NAME) return policy.includeDshAdapter === true && Boolean(getDynamicToolSpecRegistrationId(spec))
  // Runtime-plugin schemas stay deferred unless the user explicitly requests plugin tools.
  if (getDynamicToolSpecRegistrationId(spec)) return policy.includeRuntimePlugins === true
  return true
}

export function projectToolSpecsForPermissionMode(specs, permissionMode = 'normal') {
  return (Array.isArray(specs) ? specs : []).filter((spec) => (
    !(permissionMode === 'plan' && getDynamicToolSpecRegistrationId(spec))
      && isToolVisibleInPermissionMode(toolName(spec), permissionMode)
  ))
}

export function projectToolSpecsForRuntimePolicy(specs, {
  userId = null,
  toolsConfig = null,
  permissionMode = 'normal',
  fileAccessStatus = undefined,
  userToolPermissions = undefined,
  onExcluded = null,
} = {}) {
  const { disabled, allowed } = normalizeServerToolsConfig(toolsConfig)
  const disabledByTurn = new Set(disabled)
  const allowedByTurn = allowed ? new Set(allowed) : null
  const overrides = userToolOverrides(userId, userToolPermissions)
  const capabilities = workspaceToolCapabilities(fileAccessStatus)
  return projectToolSpecs((Array.isArray(specs) ? specs : []).filter((spec) => {
    const name = toolName(spec)
    const dynamicState = dynamicToolSpecRegistrationState(spec, { userId })
    let reason = null
    let stage = 'availability'
    if (!name) reason = 'invalid_schema'
    else if (!turnToolAllowed(name, allowedByTurn)) reason = TOOL_OUTSIDE_ALLOWLIST
    else if (name === 'lsp' && !hasConfiguredLspProvider()) reason = 'lsp_not_configured'
    else if (name === CODEX_MODELS_TOOL_NAME && !isCodexAppServerModelCatalogAvailable()) {
      reason = 'codex_app_server_unavailable'
    }
    else if (disabledByTurn.has(name)) reason = 'tool_disabled'
    else if (overrides[name] === false) reason = 'user_tool_disabled'
    else if (name === DSH_ADAPTER_TOOL_NAME && !dynamicState.current) {
      reason = 'dynamic_tool_registration_unbound'
      stage = 'permission'
    }
    else if (dynamicState.bound && !dynamicState.current) {
      reason = 'dynamic_tool_registration_stale'
      stage = 'permission'
    } else if (permissionMode === 'plan' && dynamicState.current) {
      reason = 'permission_mode_plan_dynamic_tool'
      stage = 'permission'
    } else if (!isToolVisibleInPermissionMode(name, permissionMode)) {
      reason = 'permission_mode_plan'
      stage = 'permission'
    } else if (!workspaceToolVisible(spec, capabilities, { userId, permissionMode })) {
      reason = CODE_EXECUTION_TOOLS.has(name)
        ? 'local_code_execution_disabled'
        : capabilities?.authorized ? 'workspace_capability_unavailable' : 'workspace_authorization_required'
      stage = 'permission'
    }
    if (!reason) return true
    if (typeof onExcluded === 'function') onExcluded({ name, reason, stage })
    return false
  }))
}

export async function resolveTurnToolSpecs({
  userId,
  baseSpecs = [],
  enabledConnectorTools,
  toolsConfig = null,
  permissionMode = 'normal',
  fileAccessStatus = undefined,
  userToolPermissions = undefined,
  prompt = '',
  messages = [],
  skillIds = [],
  onDecision = null,
  onDeferredSpecs = null,
} = {}) {
  const policy = resolveTurnToolPolicy({ prompt, messages, skillIds })
  const restricted = Object.hasOwn(toolsConfig || {}, 'editExistingPaths')
  const { mcpSpecs, browserSpecs, runtimeSpecs, skillResourceSpec, discoveryIssues } = restricted
    ? { mcpSpecs: [], browserSpecs: [], runtimeSpecs: [], skillResourceSpec: null, discoveryIssues: [] }
    : await discoverTurnToolResources({ userId, skillIds })
  const merged = new Map()
  const deliveryControlSpec = getBuiltinSpec('set_deliverables')
  for (const spec of [...baseSpecs, deliveryControlSpec, skillResourceSpec, ...mcpSpecs, ...browserSpecs, ...runtimeSpecs]) {
    const name = String(spec?.function?.name || '')
    if (name === 'lsp' && !hasConfiguredLspProvider()) continue
    if (name) merged.set(name, spec)
  }
  let connectorTools = enabledConnectorTools
  if (!Array.isArray(connectorTools)) {
    try {
      connectorTools = listEnabledIntegrationToolNames({ userId })
    } catch {
      connectorTools = []
      discoveryIssues.push({ source: 'integrations', reason: 'discovery_failed' })
    }
  }
  const connectorNames = new Set(CONNECTOR_TOOL_NAMES)
  const enabledConnectorNames = new Set(connectorTools)
  const excludedByName = new Map()
  const exclude = (name, reason, stage = 'availability') => {
    if (name && !excludedByName.has(name)) excludedByName.set(name, { name, stage, reason })
    return false
  }
  const readySpecs = [...merged.values()].filter((spec) => {
    const name = toolName(spec)
    if (name === SKILL_RESOURCE_TOOL_NAME && !skillResourceSpec) {
      return exclude(name, 'skill_resource_not_selected')
    }
    if (connectorNames.has(name)) {
      if (!enabledConnectorNames.has(name)) return exclude(name, 'integration_disabled')
    }
    return true
  })
  const deferredSpecs = projectToolSpecsForRuntimePolicy(readySpecs, {
    userId,
    toolsConfig,
    permissionMode,
    fileAccessStatus,
    userToolPermissions,
    onExcluded: ({ name, reason, stage }) => exclude(name, reason, stage),
  }).map(canonicalizeToolSpec)
    .sort((left, right) => String(left?.function?.name || '').localeCompare(String(right?.function?.name || ''), 'en'))
  if (typeof onDeferredSpecs === 'function') {
    try { onDeferredSpecs(deferredSpecs) } catch { /* discovery diagnostics must not block the turn */ }
  }
  const resolvedSpecs = deferredSpecs.filter((spec) => {
    const name = toolName(spec)
    return intentToolVisible(name, policy, spec) || exclude(name, 'intent_not_selected', 'intent')
  })
  const resolvedNames = new Set(resolvedSpecs.map(toolName))
  emitToolDecision(onDecision, {
    version: 1,
    policy: serializeToolPolicy(policy),
    candidateToolNames: [...merged.keys()].sort().slice(0, 256),
    eligibleToolNames: [...resolvedNames].sort().slice(0, 256),
    excludedTools: [...excludedByName.values()]
      .sort((left, right) => left.name.localeCompare(right.name, 'en'))
      .slice(0, 256),
    discoveryIssues: discoveryIssues.slice(0, 16),
  })
  return resolvedSpecs
}
