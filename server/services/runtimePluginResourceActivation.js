/**
 * Declarative runtime activation for non-executable distributed plugin types:
 *   - ppt-theme
 *   - prompt-template
 *   - asset-pack
 *   - agent-template
 *   - skill-bundle
 *
 * Unlike `transformer` plugins, declarative resource plugins never cross the
 * executable JS sandbox boundary. Entries are verified for path safety and
 * optional SHA-256 integrity, parsed/validated by type, deep-frozen, and
 * registered in an in-memory active resource registry supporting enable,
 * hot-reload, rollback, disable, and startup restore.
 */
import fs from 'node:fs'
import path from 'node:path'

export const DECLARATIVE_RESOURCE_PLUGIN_TYPES = Object.freeze(new Set([
  'ppt-theme',
  'prompt-template',
  'asset-pack',
  'agent-template',
  'skill-bundle',
]))

const MAX_RESOURCE_JSON_NODES = 4_096
const MAX_RESOURCE_JSON_DEPTH = 24
const activeResourceSlots = new Map()

export function isDeclarativeResourcePluginType(type) {
  return DECLARATIVE_RESOURCE_PLUGIN_TYPES.has(String(type || '').trim())
}

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value) || seen.has(value)) return value
  seen.add(value)
  for (const child of Object.values(value)) deepFreeze(child, seen)
  return Object.freeze(value)
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function validateJsonTree(value, state, depth = 0) {
  if (depth > MAX_RESOURCE_JSON_DEPTH) return 'JSON nesting exceeds 24 levels'
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) ? null : 'non-finite number in JSON'
  if (typeof value !== 'object') return 'unsupported non-JSON value'
  state.nodes += 1
  if (state.nodes > MAX_RESOURCE_JSON_NODES) return 'JSON payload exceeds node budget'
  if (Array.isArray(value)) {
    for (const item of value) {
      const err = validateJsonTree(item, state, depth + 1)
      if (err) return err
    }
    return null
  }
  if (!isPlainObject(value)) return 'JSON object must be a plain record'
  for (const child of Object.values(value)) {
    const err = validateJsonTree(child, state, depth + 1)
    if (err) return err
  }
  return null
}

function parseBoundedJsonObject(source, label) {
  let parsed
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    return { ok: false, error: `${label} must be valid JSON: ${error?.message || 'parse error'}` }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: `${label} must be a JSON object` }
  }
  const treeError = validateJsonTree(parsed, { nodes: 0 })
  if (treeError) return { ok: false, error: `${label} is invalid: ${treeError}` }
  return { ok: true, parsed }
}

function assertSafeAssetRelativePath(rawPath, rootDir) {
  const rel = String(rawPath || '').trim()
  if (!rel || rel.length > 260 || rel.includes('\0')
    || path.isAbsolute(rel) || /^[A-Za-z]:[\\/]/.test(rel)
    || rel.split(/[\\/]/).includes('..')) {
    return 'asset path must stay inside the plugin root'
  }
  if (!rootDir) return null
  const resolvedRoot = path.resolve(rootDir)
  const resolvedTarget = path.resolve(resolvedRoot, rel)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return 'asset path escapes plugin root'
  }
  if (!fs.existsSync(resolvedTarget)) return `asset file not found: ${rel}`
  return null
}

function validateAssetPackEntry(plugin, source) {
  const trimmed = String(source || '').trim()
  if (!trimmed) return { ok: false, error: 'asset-pack entry must not be empty' }
  if (String(plugin.entry || '').toLowerCase().endsWith('.json')) {
    const json = parseBoundedJsonObject(trimmed, 'asset-pack entry')
    if (!json.ok) return json
    const assets = Array.isArray(json.parsed.assets) ? json.parsed.assets : []
    for (const item of assets) {
      const candidate = typeof item === 'string' ? item : item?.path || item?.file || ''
      if (!candidate) continue
      const pathError = assertSafeAssetRelativePath(candidate, plugin.rootDir)
      if (pathError) return { ok: false, error: pathError }
    }
    return { ok: true, format: 'json', data: deepFreeze(json.parsed) }
  }
  return { ok: true, format: 'text', data: trimmed }
}

function validateAgentTemplateEntry(source) {
  const json = parseBoundedJsonObject(source, 'agent-template entry')
  if (!json.ok) return json
  const hasDescriptor = ['name', 'systemPrompt', 'system_prompt', 'instructions', 'persona', 'description']
    .some((key) => typeof json.parsed[key] === 'string' && json.parsed[key].trim().length > 0)
  if (!hasDescriptor) {
    return {
      ok: false,
      error: 'agent-template JSON must define at least one non-empty descriptor field (name, systemPrompt, instructions, persona, or description)',
    }
  }
  return { ok: true, format: 'json', data: deepFreeze(json.parsed) }
}

function validateStructuredOrTextEntry(plugin, source, label) {
  const trimmed = String(source || '').trim()
  if (!trimmed) return { ok: false, error: `${label} entry must not be empty` }
  if (String(plugin.entry || '').toLowerCase().endsWith('.json')) {
    const json = parseBoundedJsonObject(trimmed, `${label} entry`)
    if (!json.ok) return json
    return { ok: true, format: 'json', data: deepFreeze(json.parsed) }
  }
  return { ok: true, format: 'text', data: trimmed }
}

export function resourceContributionKey(plugin) {
  return `${String(plugin?.type || 'resource')}:${String(plugin?.id || '')}`
}

export function validateDeclarativeResourceEntry({ plugin, source }) {
  const type = String(plugin?.type || '').trim()
  if (!isDeclarativeResourcePluginType(type)) {
    return { ok: false, error: `unsupported declarative resource type: ${type || '<empty>'}` }
  }
  if (typeof source !== 'string') {
    return { ok: false, error: 'resource entry source must be a UTF-8 string' }
  }
  let result
  if (type === 'ppt-theme') {
    const json = parseBoundedJsonObject(source, 'ppt-theme entry')
    result = json.ok ? { ok: true, format: 'json', data: deepFreeze(json.parsed) } : json
  } else if (type === 'agent-template') {
    result = validateAgentTemplateEntry(source)
  } else if (type === 'asset-pack') {
    result = validateAssetPackEntry(plugin, source)
  } else if (type === 'prompt-template') {
    result = validateStructuredOrTextEntry(plugin, source, 'prompt-template')
  } else {
    result = validateStructuredOrTextEntry(plugin, source, 'skill-bundle')
  }
  if (!result.ok) return result
  return Object.freeze({
    ok: true,
    type,
    contributionKey: resourceContributionKey(plugin),
    format: result.format,
    data: result.data,
  })
}

function buildResourceSnapshot(release, validated) {
  return Object.freeze({
    pluginId: release.plugin.id,
    name: release.plugin.name,
    version: release.plugin.version,
    type: release.plugin.type,
    releaseId: release.releaseId,
    sourceDigest: release.sourceDigest,
    contributionKey: validated.contributionKey,
    format: validated.format,
    data: validated.data,
    activatedAt: Date.now(),
  })
}

export function activateDeclarativeResourceSlot({ release, validated }) {
  const pluginId = release.plugin.id
  const snapshot = buildResourceSnapshot(release, validated)
  const slot = Object.seal({
    release,
    resource: snapshot,
    ownershipToken: Symbol(pluginId),
  })
  activeResourceSlots.set(pluginId, slot)
  return slot
}

export function swapDeclarativeResourceSlot({ pluginId, release, validated }) {
  const slot = activeResourceSlots.get(pluginId)
  if (!slot) return null
  const previous = { release: slot.release, resource: slot.resource }
  slot.release = release
  slot.resource = buildResourceSnapshot(release, validated)
  return previous
}

export function restoreDeclarativeResourceSlot({ pluginId, previous }) {
  const slot = activeResourceSlots.get(pluginId)
  if (!slot || !previous) return
  slot.release = previous.release
  slot.resource = previous.resource
}

export function deactivateDeclarativeResourceSlot(pluginId) {
  return activeResourceSlots.delete(pluginId)
}

export function getActiveResourceSlot(pluginId) {
  return activeResourceSlots.get(pluginId) || null
}

export function hasActiveResourceSlot(pluginId) {
  return activeResourceSlots.has(pluginId)
}

export function getActivePluginResource(pluginId) {
  return activeResourceSlots.get(pluginId)?.resource || null
}

export function listActivePluginResources({ type = null } = {}) {
  const wantedType = type ? String(type).trim() : null
  return [...activeResourceSlots.values()]
    .map((slot) => slot.resource)
    .filter((entry) => !wantedType || entry.type === wantedType)
    .sort((left, right) => left.pluginId.localeCompare(right.pluginId, 'en'))
}

export function _resetActiveResourceSlotsForTests() {
  activeResourceSlots.clear()
}
