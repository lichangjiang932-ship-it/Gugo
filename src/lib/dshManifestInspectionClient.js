import { authHeaders, jsonOk } from './agentClient.js'

export const DSH_MANIFEST_MAX_BYTES = 128 * 1024
const CLASSIFICATIONS = new Set(['recognized-declarations', 'unknown', 'unsupported', 'invalid'])
const PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const RANGE = /^[A-Za-z0-9.*^~<>=|+ -]+$/
const VERSION = /^[0-9A-Za-z.+-]+$/
const PLATFORM = /^[a-z][a-z0-9_-]{0,31}$/
const LIFECYCLES = new Set(['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly'])

export function dshManifestBytes(manifest) {
  return new TextEncoder().encode(manifest).byteLength
}

function invalidResponse() { throw new TypeError('Invalid DSH manifest inspection response') }
function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function bounded(value, max, pattern) { return typeof value === 'string' && value.length > 0 && value.length <= max && pattern.test(value) }
function packageName(value) { return bounded(value, 214, PACKAGE) }
function range(value) { return bounded(value, 128, RANGE) }
function nullable(value, predicate) {
  if (value === null || predicate(value)) return value
  return invalidResponse()
}
function list(value, predicate, allowNull = false) {
  if (allowNull && value === null) return null
  if (!Array.isArray(value) || value.length > 128 || !value.every(predicate)) return invalidResponse()
  return [...value]
}
function safePath(value) {
  return typeof value === 'string' && value.length <= 240 &&
    (value.startsWith('./') ? value.slice(2) : value).split('/').every(segment =>
      /^[A-Za-z0-9_.-]+$/.test(segment) && !['.', '..'].includes(segment) && !segment.endsWith('.'))
}
function safeModule(value) {
  if (typeof value !== 'string' || value.length > 240) return false
  const parts = value.split('/')
  const count = value.startsWith('@') ? 2 : 1
  return packageName(parts.slice(0, count).join('/')) && parts.slice(count).every(segment =>
    /^[A-Za-z0-9_.-]+$/.test(segment) && !['.', '..'].includes(segment))
}
function projectBundle(bundle) {
  if (bundle === null) return null
  if (!record(bundle) || bundle.adaptationRequired !== true) return invalidResponse()
  return {
    declaredPatchPaths: list(bundle.declaredPatchPaths, safePath),
    declaredPlatforms: list(bundle.declaredPlatforms, item => bounded(item, 32, PLATFORM), true),
    listedByDefault: nullable(bundle.listedByDefault, value => typeof value === 'boolean'),
  }
}
function projectClient(client) {
  if (client === null) return null
  if (!record(client) || client.nativeUiAdaptationRequired !== true || !bounded(client.platform, 32, PLATFORM)) return invalidResponse()
  return {
    platform: client.platform,
    informationalPackageDependencies: list(client.informationalPackageDependencies, packageName, true),
    moduleRequests: list(client.moduleRequests, safeModule, true),
    immediately: nullable(client.immediately, value => typeof value === 'boolean'),
  }
}
function projectProfile(profile) {
  if (profile === null) return null
  if (!record(profile) || profile.adaptationRequired !== true) return invalidResponse()
  return { declaredBundleOrder: list(profile.declaredBundleOrder, packageName, true) }
}

function projectInspection(data) {
  const value = data?.inspection
  if (data?.ok !== true || data.schemaVersion !== 1 || !record(value) ||
      !CLASSIFICATIONS.has(value.classification) || value.sourceKind !== 'package-manifest' ||
      value.compatibility !== 'unverified' || value.trust !== 'unverified' || value.executable !== false ||
      value.tools !== 'unknown' || value.services !== 'unknown' ||
      value.basis?.publicManifestVersion !== 1 || !bounded(value.basis?.release, 128, /^dsh-v[0-9A-Za-z.+-]+$/) ||
      !bounded(value.basis?.commit, 40, /^[a-f0-9]{40}$/)) return invalidResponse()
  const base = {
    classification: value.classification,
    release: value.basis.release,
    reason: nullable(value.reason, item => bounded(item, 96, /^DSH_MANIFEST_[A-Z_]+$/)),
  }
  // A schema extension may make the whole manifest unsupported while the
  // standard roles are independently recognized. Keep those declarations
  // explicitly unverified; never preserve arbitrary unsupported metadata.
  const extensionOnly = value.classification === 'unsupported' && base.reason === 'DSH_MANIFEST_UNKNOWN_DECLARATION'
  if (value.classification === 'invalid' || (value.classification === 'unsupported' && !extensionOnly)) return base
  const bundle = projectBundle(value.bundle)
  const client = projectClient(value.client)
  const profile = projectProfile(value.profile)
  const hasRole = Boolean(bundle || client || profile)
  if ((!extensionOnly && hasRole !== (value.classification === 'recognized-declarations')) || (bundle && profile)) return invalidResponse()
  if (extensionOnly && !hasRole) return base
  return {
    ...base,
    name: nullable(value.name, packageName),
    version: nullable(value.version, item => bounded(item, 128, VERSION)),
    declaredManifestVersion: nullable(value.declaredManifestVersion, item => item === 1),
    declaredDshRange: nullable(value.declaredDshRange, range),
    dshPeerRequirements: list(value.dshPeerRequirements, item => record(item) && packageName(item.name) && range(item.range))
      .map(({ name, range: declaredRange }) => ({ name, range: declaredRange })),
    bundle, client, profile,
    installLifecycleScripts: list(value.installLifecycleScripts, item => LIFECYCLES.has(item)),
  }
}

// An explicit user action sends only the supplied text to the local endpoint.
// Never fetch a package, resolve a path, or infer install permission here.
export async function inspectDshManifestApi(manifest, { signal } = {}) {
  if (typeof manifest !== 'string' || dshManifestBytes(manifest) > DSH_MANIFEST_MAX_BYTES) {
    throw Object.assign(new TypeError('DSH manifest input too large or invalid'), { code: 'DSH_MANIFEST_TOO_LARGE' })
  }
  const response = await fetch('/api/plugins/dsh/inspect-manifest', {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ manifest }),
    signal,
  })
  return projectInspection(await jsonOk(response))
}
