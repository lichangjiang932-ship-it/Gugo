import { normalizeTurnToolAllowlist, turnToolAllowed } from '../../shared/turnToolAllowlist.js'
import { normalizeEditExistingPaths } from '../../shared/existingFileEditScope.js'
import { normalizeHostVerificationHandoff } from '../utils/hostVerificationHandoff.js'
import { normalizeDirectoryAuthorizationResolutions } from './turnResolutionRuntime.js'

export function normalizeNames(values, limit = 256) {
  return [...new Set((Array.isArray(values) ? values : []).map(String).map((name) => name.trim()).filter(Boolean))]
    .slice(0, limit)
}

export function normalizeServerToolsConfig(value) {
  const disabled = normalizeNames(value?.disabled)
  const disabledSet = new Set(disabled)
  const editExistingPaths = normalizeEditExistingPaths(value)
  const allowed = editExistingPaths?.length === 0 ? [] : normalizeTurnToolAllowlist(value)
  const enabled = normalizeNames(value?.enabled).filter((name) => !disabledSet.has(name) && (!allowed || allowed.includes(name)))
  const hostVerificationHandoff = normalizeHostVerificationHandoff({ ...value, allowed })
  return { enabled, disabled, ...(allowed === null ? {} : { allowed }),
    ...(editExistingPaths?.length ? { editExistingPaths } : {}),
    ...(hostVerificationHandoff ? { hostVerificationHandoff } : {}) }
}

export function applyDirectoryAuthorizationToolsConfig(toolsConfig, resolution) {
  const normalized = normalizeServerToolsConfig(toolsConfig)
  if (normalized.editExistingPaths) return normalized
  const resolutions = normalizeDirectoryAuthorizationResolutions(resolution)
  const accessModes = resolutions.map((entry) => (
    String(entry.access_mode || entry.accessMode || '').trim()
  ))
  const accessMode = accessModes.includes('read_write')
    ? 'read_write'
    : accessModes.includes('read_only') ? 'read_only' : ''
  if (!accessMode) return normalized

  const required = [
    'list_directory',
    'read_file',
    ...(accessMode === 'read_write'
      ? ['write_file', 'edit_file', 'apply_patch', 'patch_file', 'bash_exec', 'run_command']
      : []),
  ]
  const enabled = new Set(normalized.enabled)
  const disabled = new Set(normalized.disabled)
  for (const name of required) {
    // Directory authorization grants a path boundary; it must not silently
    // override the independent per-tool execution switch. Keep disabled
    // tools discoverable, but let the runtime gate reject their calls.
    if (!disabled.has(name) && (!normalized.allowed || normalized.allowed.includes(name))) enabled.add(name)
  }
  return {
    ...normalized,
    enabled: [...enabled].sort(),
    disabled: [...disabled].sort(),
  }
}

export function restoreDirectoryAuthorizationToolSpecs(baseSpecs, resolution, fallbackSpecs = []) {
  const current = Array.isArray(baseSpecs) ? baseSpecs : []
  const resolutions = normalizeDirectoryAuthorizationResolutions(resolution)
  const accessModes = resolutions.map((entry) => (
    String(entry.access_mode || entry.accessMode || '').trim()
  ))
  const accessMode = accessModes.includes('read_write')
    ? 'read_write'
    : accessModes.includes('read_only') ? 'read_only' : ''
  if (!accessMode) return current

  const requiredNames = new Set([
    'list_directory',
    'read_file',
    ...(accessMode === 'read_write'
      ? ['write_file', 'edit_file', 'apply_patch', 'patch_file', 'bash_exec', 'run_command']
      : []),
  ])
  const restored = new Map()
  for (const spec of current) {
    const name = String(spec?.function?.name || '')
    if (name) restored.set(name, spec)
  }
  for (const spec of Array.isArray(fallbackSpecs) ? fallbackSpecs : []) {
    const name = String(spec?.function?.name || '')
    if (requiredNames.has(name) && !restored.has(name)) restored.set(name, spec)
  }
  return [...restored.values()]
}

export function applyServerToolsConfig(specs, toolsConfig) {
  const current = (Array.isArray(specs) ? specs : []).filter((spec) => (
    Boolean(String(spec?.function?.name || '').trim())
  ))
  const { disabled, allowed } = normalizeServerToolsConfig(toolsConfig)
  const disabledNames = new Set(disabled)
  const allowedNames = allowed ? new Set(allowed) : null
  return current.filter((spec) => {
    const name = String(spec?.function?.name || '')
    return !disabledNames.has(name) && turnToolAllowed(name, allowedNames)
  })
}
