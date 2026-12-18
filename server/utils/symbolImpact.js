import fs from 'node:fs/promises'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { EXCLUDED_DIRS, walkFiles } from './fileMatching.js'

const MAX_FILES = 160
const MAX_BYTES = 3 * 1024 * 1024
const MAX_FILE_BYTES = 256 * 1024
const SCRIPT = /\.[cm]?[jt]sx?$/iu
const pathKey = file => file.replaceAll('\\', '/').replace(/^\.\//u, '')

async function sourcePaths({ anchor, runRg, signal }, selectors) {
  signal?.throwIfAborted()
  const args = ['--hidden', '--null', '--glob=*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}']
  for (const dir of EXCLUDED_DIRS) args.push(`--glob=!**/${dir}/**`)
  if (selectors) {
    args.push('--files-with-matches', '--fixed-strings', '--max-filesize=256K')
    for (const term of selectors) args.push('-e', term)
  } else args.push('--files')
  const result = await runRg([...args, '--', anchor.rgTarget], { cwd: anchor.cwd, signal })
  signal?.throwIfAborted()
  if (!result.ok) return null
  return result.stdout.split('\0').filter(Boolean).map(file => path.resolve(anchor.cwd, file)).sort()
}

// Prefer the definition and its reverse import neighbourhood over the first
// alphabetic files in a large checkout. Only the compiler can confirm an edge.
async function selectSources(options) {
  const { target, anchor, definitions, name } = options
  if ((await fs.stat(target)).isFile()) return { files: [target], total: 1 }
  const all = await sourcePaths(options) ?? walkFiles(target).filter(file => SCRIPT.test(file)).sort()
  const selected = new Set(definitions.map(hit => path.resolve(anchor.displayRoot, hit.file)))
  if (all.length <= MAX_FILES) return { files: [...new Set([...selected, ...all])], total: all.length }
  let frontier = [...selected]
  for (let depth = 0; depth < 3 && frontier.length && selected.size < MAX_FILES; depth++) {
    const selectors = new Set(depth === 0 ? [name] : [])
    for (const file of frontier.slice(0, 32)) {
      const stem = path.parse(file).name
      selectors.add(`/${stem}`)
      if (stem === 'index') selectors.add(`/${path.basename(path.dirname(file))}`)
    }
    const related = await sourcePaths(options, selectors)
    if (!related) {
      for (const file of all) {
        if (selected.size >= MAX_FILES) break
        selected.add(file)
      }
      break
    }
    frontier = related.filter(file => !selected.has(file))
    for (const file of frontier) selected.add(file)
  }
  return { files: [...selected].slice(0, MAX_FILES), total: all.length }
}

async function collectSources(options) {
  const { target, anchor } = options
  const { files, total } = await selectSources(options)
  const sources = []
  let bytes = 0
  // No project config, plugins, generated code or arbitrary dependencies are
  // loaded by the compiler. Every source is supplied by this search snapshot.
  for (const file of files) {
    options.signal?.throwIfAborted()
    const relative = path.relative(target, file)
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || !SCRIPT.test(file)) continue
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES || stat.size + bytes > MAX_BYTES) continue
      const text = await fs.readFile(file, 'utf8')
      const size = Buffer.byteLength(text)
      if (text.includes('\0') || bytes + size > MAX_BYTES) continue
      bytes += size
      sources.push({ file: pathKey(path.relative(anchor.displayRoot, file)), text })
    } catch {
      // A concurrently removed file makes the graph partial.
      continue
    }
  }
  return { sources, skipped: Math.max(0, total - sources.length) }
}

// A worker is leased exclusively. Never share a live request, a cancellation,
// or a compiler heap between different principals or different search roots.
const idle = new Map()
function discard(key) {
  const entry = idle.get(key)
  if (!entry) return
  idle.delete(key)
  clearTimeout(entry.timer)
  void entry.worker.terminate()
}

function release(key, worker) {
  discard(key)
  if (idle.size >= 2) discard(idle.keys().next().value)
  const unavailable = () => { if (idle.get(key)?.worker === worker) discard(key) }
  worker.once('error', unavailable)
  worker.once('exit', unavailable)
  const timer = setTimeout(() => discard(key), 30000)
  timer.unref()
  idle.set(key, { worker, timer, unavailable })
  worker.unref()
}

async function analyze(data, { signal, userId, target, anchor }) {
  signal?.throwIfAborted()
  const key = typeof userId === 'string' && userId.trim() && JSON.stringify([userId, target, anchor.displayRoot])
  const entry = key && idle.get(key)
  if (entry) {
    idle.delete(key)
    clearTimeout(entry.timer)
    entry.worker.off('error', entry.unavailable)
    entry.worker.off('exit', entry.unavailable)
  }
  const worker = entry?.worker || new Worker(new URL('./symbolImpactWorker.js', import.meta.url), {
    execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 192 },
  })
  worker.ref()
  let cleanup
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('analysis_timeout')), 15000)
    const cancel = () => reject(signal.reason)
    const closed = () => reject(new Error('analysis_unavailable'))
    cleanup = () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', cancel)
      worker.off('message', resolve)
      worker.off('error', reject)
      worker.off('exit', closed)
    }
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', closed)
    signal?.addEventListener('abort', cancel, { once: true })
    worker.postMessage(data)
  }).then(result => {
    cleanup()
    if (key && !signal?.aborted) release(key, worker)
    else void worker.terminate()
    return result
  }, error => {
    cleanup?.()
    void worker.terminate()
    throw error
  })
}

export async function traceSymbolImpact(options) {
  const { anchor, name, limit, clipped } = options
  const definitions = options.definitions.map(hit => ({
    file: pathKey(path.relative(anchor.displayRoot, path.resolve(anchor.displayRoot, hit.file))), line: hit.line,
  })).filter(hit => SCRIPT.test(hit.file))
  const empty = { callers: [], references: [], tests: [], truncated: true, filesAnalyzed: 0 }
  if (!definitions.length) return { ...empty, reason: 'no_js_ts_definition' }
  try {
    const { sources, skipped } = await collectSources({ ...options, definitions })
    if (!sources.length) return { ...empty, reason: 'no_readable_sources' }
    const result = await analyze({ sources, definitions, name, limit }, options)
    options.signal?.throwIfAborted()
    return { ...result, filesAnalyzed: sources.length, filesSkipped: skipped, truncated: Boolean(clipped || result.truncated || skipped) }
  } catch (error) {
    options.signal?.throwIfAborted()
    return { ...empty, reason: error?.message === 'analysis_timeout' ? 'analysis_timeout' : 'analysis_unavailable' }
  }
}
