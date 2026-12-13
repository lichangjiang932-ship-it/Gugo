/** Missing = unrestricted; an invalid or explicitly empty list grants no tools. */
export const TURN_TOOL_ALLOWLIST_LIMIT = 256
export const TURN_TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/u
export const TOOL_OUTSIDE_ALLOWLIST = 'tool_outside_allowlist'
export const HOST_PROJECT_TESTS_MODE = 'project_tests_by_host'

/**
 * Delegated turns have a separate catalog until they can inherit this restriction.
 * @param {string} name
 * @param {ReadonlySet<string> | null | undefined} allowed
 */
export const turnToolAllowed = (name, allowed) => !allowed || (name !== 'Agent' && allowed.has(name))

/** @param {unknown} value @returns {value is string[]} */
export function validTurnToolAllowlist(value) {
  return Array.isArray(value) && value.length <= TURN_TOOL_ALLOWLIST_LIMIT
    && Array.from(value).every(name => typeof name === 'string' && TURN_TOOL_NAME.test(name))
}

/** @param {{ allowed?: unknown } | null | undefined} config */
export function normalizeTurnToolAllowlist(config) {
  if (!config || !Object.hasOwn(config, 'allowed')) return null
  return validTurnToolAllowlist(config.allowed) ? [...new Set(config.allowed)].sort() : []
}
