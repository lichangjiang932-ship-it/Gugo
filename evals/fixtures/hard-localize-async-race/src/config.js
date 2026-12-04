export const DEFAULT_CONFIG = Object.freeze({
  concurrency: 4,
  defaultTtlMs: 5_000,
  maxCacheEntries: 256,
})

export function resolveConfig(overrides = {}) {
  return {
    concurrency: Number.isInteger(overrides.concurrency) && overrides.concurrency > 0
      ? overrides.concurrency
      : DEFAULT_CONFIG.concurrency,
    defaultTtlMs: Number.isFinite(overrides.defaultTtlMs) && overrides.defaultTtlMs >= 0
      ? overrides.defaultTtlMs
      : DEFAULT_CONFIG.defaultTtlMs,
    maxCacheEntries: Number.isInteger(overrides.maxCacheEntries) && overrides.maxCacheEntries > 0
      ? overrides.maxCacheEntries
      : DEFAULT_CONFIG.maxCacheEntries,
  }
}
