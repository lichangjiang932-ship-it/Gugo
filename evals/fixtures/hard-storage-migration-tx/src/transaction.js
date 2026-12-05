export function createTransactionRunner(store) {
  return async function runTransaction(fn) {
    // BUG 1: no serialization for concurrent transactions
    // BUG 2: mutates live store directly with no rollback on error/rejection
    return await fn(store)
  }
}
