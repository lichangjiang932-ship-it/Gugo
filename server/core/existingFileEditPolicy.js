import { AsyncLocalStorage } from 'node:async_hooks'

const scope = new AsyncLocalStorage()

function createExecution(binding) {
  // Only the issuing module holds its key. Neither tickets nor proofs travel
  // with the binding, a spread of the execution, or a restored checkpoint.
  const readVersions = new Map()
  const execution = { binding }
  Object.defineProperty(execution, 'readVersionsFor', {
    value(issuer) {
      if (!readVersions.has(issuer)) readVersions.set(issuer, new Map())
      return readVersions.get(issuer)
    },
  })
  return Object.freeze(execution)
}

// Host state only. The preparation marker suppresses hooks before a bound
// target exists; it cannot authorize an edit. Model arguments never set it.
export const withExistingFileEditPolicy = (binding, run) => scope.run(createExecution(binding), run)
export const existingFileEditPolicyActive = () => scope.getStore() !== undefined
export const currentExistingFileEditBinding = () => scope.getStore()?.binding ?? null
export const currentExistingFileEditExecution = () => scope.getStore() ?? null

export function existingEditDenied() {
  return {
    ok: false, denied: true, policyDenied: true, executed: false, retryable: false,
    code: 'edit_path_outside_allowlist',
    error: 'This turn may edit only host-approved existing regular files. This call did not execute.',
  }
}
