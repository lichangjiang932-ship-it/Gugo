import { AsyncLocalStorage } from 'node:async_hooks'

const scope = new AsyncLocalStorage()

// Host state only. The preparation marker suppresses hooks before a bound
// target exists; it cannot authorize an edit. Model arguments never set it.
export const withExistingFileEditPolicy = (binding, run) => scope.run(Object.freeze({ binding }), run)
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
