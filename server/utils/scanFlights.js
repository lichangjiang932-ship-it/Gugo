// One physical scan can serve concurrent readers of the same authorized
// root. Settled scans are never cached. Cancelling one subscriber must not
// terminate the scan while another subscriber still needs it.
export function createScanFlights(launch) {
  const active = new Map()
  return function scan(args, { cwd, userId, signal }) {
    signal?.throwIfAborted()
    const key = JSON.stringify([userId, cwd, args])
    let flight = active.get(key)
    if (!flight) {
      const controller = new AbortController()
      flight = { controller, readers: 0 }
      const clear = () => { if (active.get(key) === flight) active.delete(key) }
      flight.result = Promise.resolve().then(() => launch(args, { cwd, signal: controller.signal })).finally(clear)
      active.set(key, flight)
    }
    flight.readers++
    return new Promise((resolve, reject) => {
      const abort = () => {
        reject(signal.reason)
        if (--flight.readers === 0 && active.get(key) === flight) {
          active.delete(key)
          flight.controller.abort()
        }
      }
      signal?.addEventListener('abort', abort, { once: true })
      flight.result.then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort))
    })
  }
}
