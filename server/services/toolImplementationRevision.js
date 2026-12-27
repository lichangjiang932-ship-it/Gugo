import { createHash } from 'node:crypto'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { listEnabledMcpServerRevisionIdentities } from '../mcp/mcpStore.js'
import { CONNECTOR_TOOL_NAMES } from './connectorTools.js'
import { getBuiltinSpec, getDynamicTool, getDynamicToolSpecRegistrationId, isCurrentDshAdapterTool } from './toolRegistry.js'
import { DSH_ADAPTER_TOOL_NAME } from '../utils/dshAdapterToolContract.js'

export const TOOL_IMPLEMENTATION_REVISION_VERSION = 1
export const TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE = 'TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const REPOSITORY_ROOT = resolve(MODULE_DIR, '..', '..')
const LOCAL_IMPORT_PATTERN = /\b(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"](\.[^'"]+)['"]/gu
const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/gu
const SOURCE_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs', '.json'])
const CONNECTOR_TOOL_NAME_SET = new Set(CONNECTOR_TOOL_NAMES)
const localRevisionCache = new Map()
const BUILTIN_ENTRIES = [
  'server/services/loop/heuristics/toolExecutor.js',
  'server/utils/toolSchemaCatalog.js',
]
let builtinWarmup = null

function revisionError(message) {
  const error = new Error(message)
  error.code = TOOL_IMPLEMENTATION_REVISION_UNAVAILABLE
  error.statusCode = 409
  error.retryable = false
  error.unsafeToReplay = true
  return error
}

function sha256(value) {
  return `sha256-${createHash('sha256').update(value).digest('hex')}`
}

function repositoryLabel(filePath) {
  const label = relative(REPOSITORY_ROOT, filePath).replace(/\\/gu, '/')
  if (!label || label === '..' || label.startsWith('../') || isAbsolute(label)) {
    throw revisionError('tool implementation source escapes the repository root')
  }
  return label
}

function importCandidates(importerPath, specifier) {
  const clean = String(specifier || '').split(/[?#]/u, 1)[0]
  const base = resolve(dirname(importerPath), clean)
  const candidates = extname(base)
    ? [base]
    : [
        ...SOURCE_EXTENSIONS.map((extension) => `${base}${extension}`),
        ...SOURCE_EXTENSIONS.map((extension) => resolve(base, `index${extension}`)),
      ]
  return candidates.filter((candidate) => {
    try {
      repositoryLabel(candidate)
      return true
    } catch {
      return false
    }
  })
}

function localImports(source) {
  const imports = new Set()
  for (const pattern of [LOCAL_IMPORT_PATTERN, DYNAMIC_IMPORT_PATTERN]) {
    pattern.lastIndex = 0
    let match
    while ((match = pattern.exec(source)) !== null) imports.add(match[1])
  }
  return [...imports]
}

function graphKey(entryLabels) {
  return [...entryLabels].sort().join('\u0000')
}

function moduleGraphRevision(entryLabels) {
  const cacheKey = graphKey(entryLabels)
  if (localRevisionCache.has(cacheKey)) return localRevisionCache.get(cacheKey)
  const pending = [...entryLabels].map((label) => resolve(REPOSITORY_ROOT, label))
  const sources = new Map()
  while (pending.length) {
    const filePath = pending.pop()
    const label = repositoryLabel(filePath)
    if (sources.has(label)) continue
    let source
    try {
      source = readFileSync(filePath, 'utf8')
    } catch (error) {
      throw revisionError(`cannot read tool implementation source ${label}: ${error?.message || error}`)
    }
    sources.set(label, source)
    for (const specifier of localImports(source)) {
      const importedPath = importCandidates(filePath, specifier).find(candidate => existsSync(candidate))
      if (importedPath) pending.push(importedPath)
    }
  }
  return cacheGraphRevision(cacheKey, sources)
}

function cacheGraphRevision(cacheKey, sources) {
  // A synchronous caller may have finished first. Never replace a revision
  // already used by a checkpoint during this process lifetime.
  if (localRevisionCache.has(cacheKey)) return localRevisionCache.get(cacheKey)
  const hash = createHash('sha256')
  for (const [label, source] of [...sources].sort(([left], [right]) => left.localeCompare(right, 'en'))) {
    hash.update(label)
    hash.update('\u0000')
    hash.update(source)
    hash.update('\u0000')
  }
  const revision = `sha256-${hash.digest('hex')}`
  localRevisionCache.set(cacheKey, revision)
  return revision
}

async function firstExistingImport(filePath, specifier) {
  for (const candidate of importCandidates(filePath, specifier)) {
    try {
      await fs.access(candidate)
      return candidate
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
  }
  return null
}

async function readBuiltinGraph(cacheKey) {
  const pending = BUILTIN_ENTRIES.map(label => resolve(REPOSITORY_ROOT, label))
  const seen = new Set(pending)
  const sources = new Map()
  while (pending.length) {
    const batch = pending.splice(0, 12)
    await Promise.all(batch.map(async filePath => {
      const label = repositoryLabel(filePath)
      try {
        const source = await fs.readFile(filePath, 'utf8')
        sources.set(label, source)
        for (const specifier of localImports(source)) {
          const imported = await firstExistingImport(filePath, specifier)
          if (!imported || seen.has(imported)) continue
          seen.add(imported)
          pending.push(imported)
        }
      } catch (error) {
        throw revisionError(`cannot read tool implementation source ${label}: ${error.message}`)
      }
    }))
  }
  return cacheGraphRevision(cacheKey, sources)
}

// Only immutable host source is shared. MCP registration and configuration
// generation are still resolved against the current user on every turn.
export function warmBuiltinToolRevision() {
  const key = graphKey(BUILTIN_ENTRIES)
  if (localRevisionCache.has(key)) return Promise.resolve(localRevisionCache.get(key))
  builtinWarmup ??= readBuiltinGraph(key).finally(() => { builtinWarmup = null })
  return builtinWarmup
}

function connectorRevision() {
  return moduleGraphRevision(['server/services/connectorTools.js'])
}

function mcpBridgeRevision() {
  return moduleGraphRevision([
    'server/mcp/mcpManager.js',
    'server/mcp/mcpToolRegistry.js',
  ])
}

function normalizedToolNames(toolSpecs) {
  return [...new Set((Array.isArray(toolSpecs) ? toolSpecs : [])
    .map((spec) => String(spec?.function?.name || '').trim())
    .filter(Boolean))].sort((left, right) => left.localeCompare(right, 'en'))
}

function mcpServerForRegistration(servers, registration, userId) {
  const source = String(registration?.source || '')
  return servers.find((server) => source === `${userId}:${server.id}`) || null
}

function mcpToolRevision({ bridgeRevision, name, server }) {
  return sha256(JSON.stringify({
    bridgeRevision,
    configurationGeneration: server.updatedAt,
    serverId: server.id,
    toolName: name,
    transport: server.transport,
  }))
}

/**
 * Return a secret-free, replay-stable identity for executable server tools.
 * MCP credentials, endpoints, commands and arguments are never selected from
 * storage; any config write is represented only by the updatedAt generation.
 */
export function resolveToolImplementationRevisions({ userId = null, toolSpecs = [] } = {}) {
  const names = normalizedToolNames(toolSpecs)
  const implementations = {
    version: TOOL_IMPLEMENTATION_REVISION_VERSION,
    builtinRevision: moduleGraphRevision(BUILTIN_ENTRIES),
    connectorRevision: null,
    mcpTools: [],
  }
  let mcpServers = null
  let bridgeRevision = null
  for (const name of names) {
    if (name === DSH_ADAPTER_TOOL_NAME) {
      const spec = toolSpecs.find((candidate) => candidate?.function?.name === name)
      const registrationId = getDynamicToolSpecRegistrationId(spec)
      if (!registrationId || !isCurrentDshAdapterTool(name, { userId, registrationId })) {
        throw revisionError('DSH adapter has no current scoped registration')
      }
      // Process-local fixture registration identity is deliberately part of the
      // revision: a reinstall/restart cannot consume an old approval or replay.
      const current = getDynamicTool(name, { userId })
      implementations.dshTools = [{
        name, revision: sha256(JSON.stringify({ registrationId, source: current.source })),
      }]
      continue
    }
    if (getBuiltinSpec(name)) continue
    const registration = getDynamicTool(name, { userId })
    if (registration?.origin === 'connector' || CONNECTOR_TOOL_NAME_SET.has(name)) {
      implementations.connectorRevision ||= connectorRevision()
      continue
    }
    if (registration?.origin !== 'mcp' && !name.startsWith('mcp__')) continue
    if (!userId || registration?.origin !== 'mcp') {
      throw revisionError(`MCP tool ${name} has no verifiable local registration`)
    }
    mcpServers ||= listEnabledMcpServerRevisionIdentities(userId)
    const server = mcpServerForRegistration(mcpServers, registration, userId)
    if (!server) throw revisionError(`MCP tool ${name} has no verifiable configuration generation`)
    bridgeRevision ||= mcpBridgeRevision()
    implementations.mcpTools.push({
      name,
      revision: mcpToolRevision({ bridgeRevision, name, server }),
    })
  }
  return implementations
}

export const _toolImplementationRevisionInternals = Object.freeze({
  localImports,
  moduleGraphRevision,
})
