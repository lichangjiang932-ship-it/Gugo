import { validTurnToolAllowlist } from './turnToolAllowlist.js'

export const EDIT_EXISTING_PATHS_LIMIT = 64
const FILE_PHASE = new Set(['read_file', 'list_directory', 'grep_code', 'find_files', 'find_symbol', 'list_imports', 'edit_file'])
const DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu
const CONTROL_ENTRY = /^(?:\.git|\.gugo|\.artifacts)$/iu

/** @param {unknown} name */
export const existingFileEditToolAllowed = name => typeof name === 'string' && FILE_PHASE.has(name)

/** @param {unknown} value @returns {value is string} */
export function validEditExistingPath(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 240
    && value.split('/').every(part => /^[A-Za-z0-9_.-]+$/u.test(part) && !part.endsWith('.')
      && !DEVICE_NAME.test(part) && !CONTROL_ENTRY.test(part))
}

/** @param {unknown} value @returns {value is string[]} */
export function validEditExistingPaths(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= EDIT_EXISTING_PATHS_LIMIT
    && Array.from(value).every(validEditExistingPath)
}

/** @param {unknown} allowed @param {unknown} paths */
export function isExistingFileEditScope(allowed, paths) {
  return validEditExistingPaths(paths) && validTurnToolAllowlist(allowed) && allowed.includes('read_file')
    && allowed.includes('edit_file') && allowed.every(name => FILE_PHASE.has(name))
}

/** @param {string[]} paths */
export function canonicalEditExistingPaths(paths) {
  return [...new Set(paths)].sort()
}

// null means the caller did not request the boundary; [] is an invalid boundary, not a grant.
/** @param {{ allowed?: unknown, editExistingPaths?: unknown } | null | undefined} config */
export function normalizeEditExistingPaths(config) {
  if (!config || !Object.hasOwn(config, 'editExistingPaths')) return null
  const paths = config.editExistingPaths
  return validEditExistingPaths(paths) && isExistingFileEditScope(config.allowed, paths)
    ? canonicalEditExistingPaths(paths)
    : []
}
