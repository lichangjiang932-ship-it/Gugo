import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

// These parsers are synchronous. Resolve jsdom only when a task actually
// needs browser DOM semantics; Node caches the module after the first use.
export function createDocumentDom(source, options, quiet = false) {
  const { JSDOM, VirtualConsole } = require('jsdom')
  return new JSDOM(source, quiet ? { ...options, virtualConsole: new VirtualConsole() } : options)
}
