export function shouldRetry(error, attempt, maxRetries) {
  if (error?.permanent === true) return false
  // BUG: off-by-one prevents final allowed retry
  return attempt < maxRetries - 1
}
