import {
  captureDesktopPreview,
  evaluateInDesktopPreview,
  getDesktopBrowserHost,
  readDesktopPreviewConsole,
} from './desktopBrowserClient.js'
import { deliverPreviewFacts } from './previewClient.js'
import { planFactsOperations } from './previewPageScripts.js'

/**
 * Perform one page-facts request against the live view.
 *
 * The seams are injectable so the whole path can be tested without Electron: in
 * the app they are the docked view, in a test they are whatever the test says the
 * page did. One failing step does not abandon the rest — a verification wants the
 * screenshot even when the selector it was asked about is gone.
 */
export async function runPreviewFacts(request, {
  capture = captureDesktopPreview,
  evaluate = evaluateInDesktopPreview,
  consoleEntries = readDesktopPreviewConsole,
  getHost = getDesktopBrowserHost,
  isCurrent = () => true,
} = {}) {
  const results = []
  const errors = []
  for (const step of planFactsOperations(request?.ops)) {
    if (!isCurrent()) {
      errors.push({ kind: step.kind, message: 'PREVIEW_ABORTED' })
      break
    }
    try {
      if (step.kind === 'screenshot') results.push({ kind: 'screenshot', ...await capture() })
      else if (step.kind === 'console') results.push({ kind: 'console', ...await consoleEntries({ clear: true }) })
      else if (step.kind === 'navigate') results.push({ kind: 'navigate', ...await getHost()?.navigate(step.url) })
      else results.push({ kind: step.kind, ...await evaluate(step.script) })
    } catch (error) {
      errors.push({ kind: step.kind, message: error?.message || String(error) })
    }
  }
  return { results, errors }
}

/**
 * Collect and hand back, for the panel's poll loop.
 *
 * A request that has already been answered in this session is remembered: the
 * poll runs every couple of seconds, and running the same click twice because a
 * response was slow would be the panel acting on the page twice.
 */
export function createFactsRelay({ run = runPreviewFacts, deliver = deliverPreviewFacts } = {}) {
  const handled = new Map()
  return async function relayPendingFacts({ workspaceRoot, requests, isCurrent = () => true } = {}) {
    const list = Array.isArray(requests) ? requests : []
    // The server polls expose only outstanding requests, including any replies
    // lost in transit. Release cached screenshots as soon as their IDs disappear.
    const pending = new Set(list.map(request => request?.id))
    for (const id of handled.keys()) {
      if (!pending.has(id)) handled.delete(id)
    }
    for (const request of list) {
      if (!isCurrent()) return
      if (!request?.id) continue
      const saved = handled.get(request.id)
      if (saved && !saved.retry) continue
      const entry = saved || {}
      entry.retry = false
      handled.set(request.id, entry)
      if (!saved) entry.outcome = await run(request, { isCurrent })
      if (!isCurrent()) {
        entry.retry = true
        return
      }
      try {
        await deliver({ workspaceRoot, id: request.id, ...entry.outcome })
        entry.outcome = null
      } catch (error) {
        // Retry the reply on the next poll, never replay a click or keystroke.
        entry.retry = true
        throw error
      }
    }
  }
}
