import {
  attachRuntimePluginBeginRevoke,
  createRuntimePluginRevokeReceipt,
} from '../../plugins/runtimePluginContributionLifecycle.js'

export const LOOP_EVENT_NAMES = Object.freeze([
  'pre-step',
  'request',
  'request-error',
  'pre-tool',
  'post-tool',
  'compaction',
  'turn-stopping',
])

const LOOP_EVENT_NAME_SET = new Set(LOOP_EVENT_NAMES)

function assertEventName(event) {
  if (!LOOP_EVENT_NAME_SET.has(event)) {
    throw new TypeError(`Unknown loop event: ${String(event)}`)
  }
}

function assertListener(listener) {
  if (typeof listener !== 'function') {
    throw new TypeError('Loop event listener must be a function')
  }
}

/**
 * Per-loop event bus. Dispatch always snapshots listeners so registering or
 * removing a listener during an event only affects subsequent dispatches.
 */
export function createLoopEvents() {
  const listeners = new Map(LOOP_EVENT_NAMES.map((event) => [event, new Set()]))

  const snapshot = (event) => {
    assertEventName(event)
    return [...listeners.get(event)]
  }

  const has = (event) => {
    assertEventName(event)
    return listeners.get(event).size > 0
  }

  const on = (event, listener) => {
    assertEventName(event)
    assertListener(listener)
    listeners.get(event).add(listener)
    const dispose = () => off(event, listener)
    return attachRuntimePluginBeginRevoke(dispose, () => {
      dispose()
      return createRuntimePluginRevokeReceipt('revoked')
    })
  }

  const off = (event, listener) => {
    assertEventName(event)
    assertListener(listener)
    return listeners.get(event).delete(listener)
  }

  const emit = async (event, value, context) => Promise.all(
    snapshot(event).map((listener) => listener(value, context)),
  )

  const serial = async (event, value, context) => {
    const results = []
    for (const listener of snapshot(event)) {
      results.push(await listener(value, context))
    }
    return results
  }

  const observe = async (event, value, context) => {
    const results = []
    for (const listener of snapshot(event)) {
      try {
        results.push({ ok: true, value: await listener(value, context) })
      } catch (error) {
        results.push({ ok: false, error })
      }
    }
    return results
  }

  const waterfall = async (event, value, context) => {
    let current = value
    for (const listener of snapshot(event)) {
      const next = await listener(current, context)
      if (next !== undefined) current = next
    }
    return current
  }

  return Object.freeze({ has, on, off, emit, observe, serial, waterfall })
}

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) deepFreeze(child, seen)
  return Object.freeze(value)
}

export function immutableEventSnapshot(value, label = 'loop event') {
  try {
    return deepFreeze(structuredClone(value))
  } catch {
    return deepFreeze({
      unavailable: true,
      reason: `${label} payload was not cloneable data`,
    })
  }
}

export async function observeLoopEvent({
  loopEvents,
  event,
  value,
  context = {},
} = {}) {
  if (!loopEvents) return immutableEventSnapshot(value, event)
  if (typeof loopEvents.has === 'function' && !loopEvents.has(event)) return null
  const payload = immutableEventSnapshot(value, event)
  const eventContext = immutableEventSnapshot(context, `${event} context`)
  if (typeof loopEvents.observe === 'function') {
    await loopEvents.observe(event, payload, eventContext)
  } else if (typeof loopEvents.serial === 'function') {
    try {
      await loopEvents.serial(event, payload, eventContext)
    } catch { /* observer errors do not own host control flow */ }
  } else if (typeof loopEvents.waterfall === 'function') {
    try {
      await loopEvents.waterfall(event, payload, eventContext)
    } catch { /* compatibility bus: preserve observer fail-open semantics */ }
  }
  return payload
}

/** Observe one model/tool-loop iteration without granting prompt or tool mutation authority. */
export async function runPreStep({ loopEvents, context = {}, state = {} } = {}) {
  if (!loopEvents) return state
  await observeLoopEvent({
    loopEvents,
    event: 'pre-step',
    value: state,
    context: {
      ...(context && typeof context === 'object' ? context : {}),
      iteration: state?.iteration ?? context?.iteration ?? 0,
    },
  })
  return state
}
