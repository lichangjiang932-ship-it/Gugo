// @ts-check
import { getHeapStatistics } from 'node:v8'
import { logger } from './logger.js'

// Bytes throughout. arrayBuffers is included in external, not additive to it.
/** @returns {{pid: number, rss: number, heapUsed: number, heapTotal: number, external: number, arrayBuffers: number, heapLimit: number, peakRss: number}} */
export function processMemory() {
  const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage()
  return {
    pid: process.pid, rss, heapUsed, heapTotal, external, arrayBuffers,
    heapLimit: getHeapStatistics().heap_size_limit,
    peakRss: process.resourceUsage().maxRSS * 1024,
  }
}

/** @param {string} [reason] */
export function recordProcessMemory(reason) {
  try {
    const memory = processMemory()
    logger.info('runtime.memory', { reason, ...memory })
    if (reason === 'turn-end' && process.env.GUGO_DESKTOP_PARENT_GUARD === 'ipc-v1' && process.connected && typeof process.send === 'function') {
      process.send({ type: 'runtime.memory', memory }, () => {})
    }
  } catch { /* Diagnostics cannot change a turn outcome. */ }
}

/** @param {{once: (event: string, listener: () => void) => unknown}} server */
export function monitorServerMemory(server) {
  const timer = setInterval(() => recordProcessMemory('interval'), 30_000)
  timer.unref()
  server.once('close', () => clearInterval(timer))
}
