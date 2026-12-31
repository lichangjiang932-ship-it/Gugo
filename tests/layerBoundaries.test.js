import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { extractStaticModuleLoads } from './helpers/staticModuleGraph.js'

const ROOT = path.resolve(import.meta.dirname, '..')

const COMPOSITION_ROOT_CORE_FILES = new Set([
  'server/core/builtinHttpCapabilities.js',
  'server/core/builtinLifecycleAssembly.js',
  'server/core/headlessLifecycleAssembly.js',
])

// Frozen ratchets: existing cross-layer edges may shrink, never increase.
const RATCHET_CEILINGS = Object.freeze({
  nonCompositionCoreToServices: 1,
  adaptersToServices: 51,
  servicesToAdapters: 89,
  coreToServicesTotal: 35,
})

function walkJsFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkJsFiles(full, acc)
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) acc.push(full)
  }
  return acc
}

function layerOf(relPath) {
  if (relPath.startsWith('shared/')) return 'shared'
  if (relPath.startsWith('src/')) return 'src'
  const match = relPath.match(/^server\/([^/]+)\//)
  if (match) return `server/${match[1]}`
  return relPath.startsWith('server/') ? 'server-root' : 'other'
}

function collectLayerEdges() {
  const edges = []
  for (const base of ['server', 'shared']) {
    for (const file of walkJsFiles(path.join(ROOT, base))) {
      const fromRel = path.relative(ROOT, file).split(path.sep).join('/')
      const fromLayer = layerOf(fromRel)
      const source = fs.readFileSync(file, 'utf8')
      const { loads } = extractStaticModuleLoads(source, {
        file,
        sourceType: file.endsWith('.cjs') ? 'script' : 'module',
      })
      for (const load of loads) {
        if (!load.specifier.startsWith('.')) {
          edges.push({ fromRel, fromLayer, toRel: load.specifier, toLayer: 'external', line: load.line })
          continue
        }
        const target = path.resolve(path.dirname(file), load.specifier)
        const toRel = path.relative(ROOT, target).split(path.sep).join('/')
        const toLayer = layerOf(toRel)
        if (fromLayer !== toLayer) {
          edges.push({ fromRel, fromLayer, toRel, toLayer, line: load.line })
        }
      }
    }
  }
  return edges
}

test('zero-violation architectural layer boundaries hold across shared and server modules', () => {
  const edges = collectLayerEdges()
  const sharedToApp = edges.filter((e) => e.fromLayer === 'shared' && (e.toLayer.startsWith('server') || e.toLayer === 'src'))
  const servicesToRoutes = edges.filter((e) => e.fromLayer === 'server/services' && e.toLayer === 'server/routes')
  const adaptersToRoutes = edges.filter((e) => e.fromLayer === 'server/adapters' && e.toLayer === 'server/routes')
  const utilsToRoutes = edges.filter((e) => e.fromLayer === 'server/utils' && e.toLayer === 'server/routes')
  const pluginsToRoutes = edges.filter((e) => e.fromLayer === 'server/plugins' && e.toLayer === 'server/routes')
  const nonCompositionCoreToRoutesOrDb = edges.filter((e) => (
    e.fromLayer === 'server/core'
    && !COMPOSITION_ROOT_CORE_FILES.has(e.fromRel)
    && (e.toLayer === 'server/routes' || e.toRel === 'server/db.js')
  ))

  const external = edges.filter((e) => e.toLayer === 'external')
  const httpFrameworks = external.filter((e) => (
    e.fromRel.startsWith('server/') && /^(express|fastify|koa)(\/|$)/.test(e.toRel)
  ))
  const servicesToReact = external.filter((e) => (
    e.fromLayer === 'server/services' && /^react(-dom)?(\/|$)/.test(e.toRel)
  ))

  assert.deepEqual(httpFrameworks, [], 'server/ must use the existing HTTP stack')
  assert.deepEqual(servicesToReact, [], 'server/services/ must not import React')
  assert.deepEqual(sharedToApp, [], 'shared/ must remain independent of server/ and src/')
  assert.deepEqual(servicesToRoutes, [], 'server/services/ must not import server/routes/')
  assert.deepEqual(adaptersToRoutes, [], 'server/adapters/ must not import server/routes/')
  assert.deepEqual(utilsToRoutes, [], 'server/utils/ must not import server/routes/')
  assert.deepEqual(pluginsToRoutes, [], 'server/plugins/ must not import server/routes/')
  assert.deepEqual(nonCompositionCoreToRoutesOrDb, [], 'non-composition server/core/ modules must not import routes or server/db.js')
})

test('legacy cross-layer coupling edges stay frozen at or below baseline ceilings', () => {
  const edges = collectLayerEdges()
  const nonCompositionCoreToServices = edges.filter((e) => (
    e.fromLayer === 'server/core' && !COMPOSITION_ROOT_CORE_FILES.has(e.fromRel) && e.toLayer === 'server/services'
  ))
  const adaptersToServices = edges.filter((e) => e.fromLayer === 'server/adapters' && e.toLayer === 'server/services')
  const servicesToAdapters = edges.filter((e) => e.fromLayer === 'server/services' && e.toLayer === 'server/adapters')
  const coreToServicesTotal = edges.filter((e) => e.fromLayer === 'server/core' && e.toLayer === 'server/services')

  assert.ok(
    nonCompositionCoreToServices.length <= RATCHET_CEILINGS.nonCompositionCoreToServices,
    `non-composition core -> services grew to ${nonCompositionCoreToServices.length} (ceiling ${RATCHET_CEILINGS.nonCompositionCoreToServices})`,
  )
  assert.ok(
    adaptersToServices.length <= RATCHET_CEILINGS.adaptersToServices,
    `adapters -> services grew to ${adaptersToServices.length} (ceiling ${RATCHET_CEILINGS.adaptersToServices})`,
  )
  assert.ok(
    servicesToAdapters.length <= RATCHET_CEILINGS.servicesToAdapters,
    `services -> adapters grew to ${servicesToAdapters.length} (ceiling ${RATCHET_CEILINGS.servicesToAdapters})`,
  )
  assert.ok(
    coreToServicesTotal.length <= RATCHET_CEILINGS.coreToServicesTotal,
    `core -> services grew to ${coreToServicesTotal.length} (ceiling ${RATCHET_CEILINGS.coreToServicesTotal})`,
  )
})
