import { resolveConfig } from '../config.js'
import { buildCacheKey } from '../cache/keyBuilder.js'
import { createSingleflight } from '../cache/singleflight.js'
import { createTtlCache } from '../cache/ttlCache.js'
import { createWorkerPool } from '../queue/workerPool.js'
import { createMetrics } from '../metrics.js'
import { createLogger } from '../logger.js'
import { isAbortError } from '../errors.js'

export function createJobRunner(options = {}) {
  const config = resolveConfig(options)
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const cache = createTtlCache({ maxEntries: config.maxCacheEntries, now })
  const singleflight = createSingleflight()
  const pool = createWorkerPool({ concurrency: config.concurrency })
  const metrics = createMetrics()
  const logger = createLogger(options.onLog)

  async function execute({ tenantId = '', namespace = '', key, params = null, ttlMs = config.defaultTtlMs, signal } = {}, compute) {
    if (!key) throw new Error('key is required')
    if (typeof compute !== 'function') throw new TypeError('compute must be a function')
    const cacheKey = buildCacheKey({ tenantId, namespace, key, params })
    const cached = cache.get(cacheKey)
    if (cached.hit) {
      metrics.inc('cacheHits')
      return cached.value
    }
    metrics.inc('cacheMisses')
    const hadInflight = singleflight.size() > 0
    try {
      const value = await singleflight.run(
        cacheKey,
        ({ signal: sharedSignal }) => pool.schedule(() => {
          metrics.inc('executions')
          return compute({ signal: sharedSignal, cacheKey })
        }, { signal: sharedSignal }),
        { signal },
      )
      if (hadInflight) metrics.inc('coalesced')
      cache.set(cacheKey, value, ttlMs)
      return value
    } catch (error) {
      if (isAbortError(error)) metrics.inc('aborts')
      else metrics.inc('failures')
      logger.warn('job.failed', { cacheKey, message: error?.message || String(error) })
      throw error
    }
  }

  return {
    execute,
    clearCache: () => cache.clear(),
    getMetrics: () => metrics.snapshot(),
    getPoolStats: () => pool.stats(),
    getLogs: () => logger.getRecords(),
  }
}
