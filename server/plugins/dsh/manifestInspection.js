// Data-only inspection of the public package.json declarations at the pinned
// upstream DSH release. This is NOT a loader, installer or permission grant.
export const DSH_MANIFEST_INSPECTION_BASIS = Object.freeze({
  release: 'dsh-v0.2.2-rc.5',
  commit: '9c2670d3bce5275e0d1610272958121af87787bb',
  publicManifestVersion: 1,
})

export const DSH_MANIFEST_JSON_MAX_BYTES = 128 * 1024
const MAX_ITEMS = 128
const MAX_DEPTH = 16
const MAX_NODES = 8_192
const PACKAGE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const PLATFORM_RE = /^[a-z][a-z0-9_-]{0,31}$/
const DSH_KEYS = new Set(['manifestVersion', 'bundle', 'profile', 'client'])
const INSTALL_LIFECYCLES = ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly']
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function fail(reason, classification = 'invalid') {
  const error = new Error(reason)
  error.classification = classification
  error.reason = reason
  throw error
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value, max) {
  return typeof value === 'string' && value.length <= max && value.length > 0 &&
    value.trim() === value && !/[\p{Cc}\p{Cf}<>]/u.test(value)
}

function packageName(value) {
  return text(value, 214) && PACKAGE_RE.test(value)
}

function exactVersion(value) {
  if (!text(value, 128)) return false
  const match = SEMVER_RE.exec(value)
  return !!match && (!match[4] || match[4].split('.').every(part => !/^0\d+$/.test(part)))
}

// Ranges are author-declared display strings, not interpreted compatibility.
function declaredRange(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value.trim() === value && /^[A-Za-z0-9.*^~<>=|+ -]+$/.test(value)
}

function packagePath(value) {
  if (!text(value, 240)) return false
  const relative = value.startsWith('./') ? value.slice(2) : value
  return relative.split('/').every(segment =>
    /^[A-Za-z0-9_.-]+$/.test(segment) && segment !== '.' && segment !== '..' && !segment.endsWith('.'),
  )
}

function moduleSpecifier(value) {
  if (!text(value, 240)) return false
  const parts = value.split('/')
  const length = value.startsWith('@') ? 2 : 1
  return packageName(parts.slice(0, length).join('/')) &&
    parts.slice(length).every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')
}

function arrayOf(value, validator, { nonempty = false, reason }) {
  if (!Array.isArray(value) || value.length > MAX_ITEMS ||
    (nonempty && value.length === 0) || !value.every(validator)) fail(reason)
  return Object.freeze([...value])
}

function recognizedObject(value, permitted, reason) {
  if (!isRecord(value)) fail(reason)
  if (Object.keys(value).some(key => !permitted.includes(key))) {
    fail('DSH_MANIFEST_UNKNOWN_DECLARATION', 'unsupported')
  }
}

function optionalArray(value, validate, options) {
  return value === undefined ? null : arrayOf(value, validate, options)
}

function boolOrNull(value) {
  if (value === undefined) return null
  if (typeof value !== 'boolean') fail('DSH_MANIFEST_BOOLEAN_INVALID')
  return value
}

function readJson(json) {
  if (typeof json !== 'string') fail('DSH_MANIFEST_EXPECTED_JSON_TEXT')
  if (Buffer.byteLength(json, 'utf8') > DSH_MANIFEST_JSON_MAX_BYTES) fail('DSH_MANIFEST_TOO_LARGE')
  let parsed
  try { parsed = JSON.parse(json) } catch { fail('DSH_MANIFEST_JSON_INVALID') }
  if (!isRecord(parsed)) fail('DSH_MANIFEST_EXPECTED_OBJECT')
  const todo = [[parsed, 0]]
  let nodes = 0
  while (todo.length) {
    const [value, depth] = todo.pop()
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) fail('DSH_MANIFEST_COMPLEXITY_LIMIT')
    if (value === null || typeof value !== 'object') continue
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) fail('DSH_MANIFEST_UNSAFE_KEY')
      todo.push([child, depth + 1])
    }
  }
  return parsed
}

function report(classification, sourceKind, data = {}) {
  return Object.freeze({
    basis: DSH_MANIFEST_INSPECTION_BASIS,
    classification,
    sourceKind,
    trust: 'unverified',
    executable: false,
    compatibility: 'unverified',
    // Cordis tools/services are declared/registered by plugin code, NOT by
    // this public package schema. Client inject is package edges, not services.
    tools: 'unknown',
    services: 'unknown',
    name: null,
    version: null,
    declaredManifestVersion: null,
    declaredDshRange: null,
    dshPeerRequirements: Object.freeze([]),
    bundle: null,
    client: null,
    profile: null,
    installLifecycleScripts: Object.freeze([]),
    reason: null,
    ...data,
  })
}

function inspectCatalogEntry(value) {
  // Consume only the existing projected discovery row. A catalog record can
  // never self-promote to a manifest, even if it adds a forged dsh object.
  if (!packageName(value.name) || !exactVersion(value.version)) fail('DSH_MANIFEST_IDENTITY_INVALID')
  const range = value.dshRange
  return report('catalog-only', 'catalog-entry', {
    name: value.name, version: value.version,
    declaredDshRange: declaredRange(range) ? range : null,
    reason: 'DSH_CATALOG_NOT_PACKAGE_MANIFEST',
  })
}

function inspectPackageManifest(value) {
  const dsh = value.dsh
  let unknownDshDeclaration = false
  if (dsh !== undefined) {
    if (!isRecord(dsh)) fail('DSH_MANIFEST_DSH_INVALID')
    // Unknown public-schema extensions never establish compatibility. Retain
    // independently validated standard role declarations for review only.
    unknownDshDeclaration = Object.keys(dsh).some(key => !DSH_KEYS.has(key))
    if (dsh.manifestVersion !== undefined && dsh.manifestVersion !== 1) {
      fail('DSH_MANIFEST_VERSION_UNSUPPORTED', 'unsupported')
    }
    if (dsh.bundle !== undefined && dsh.profile !== undefined) {
      fail('DSH_MANIFEST_ROLE_CONFLICT', 'unsupported')
    }
  }
  // DSH local profile readers accept partial package identities. A published
  // plugin/candidate manifest must carry its explicit name and exact version.
  const localProfile = dsh?.profile !== undefined
  if ((!localProfile || value.name !== undefined) && !packageName(value.name)) fail('DSH_MANIFEST_IDENTITY_INVALID')
  if ((!localProfile || value.version !== undefined) && !exactVersion(value.version)) fail('DSH_MANIFEST_IDENTITY_INVALID')
  if (value.engines !== undefined && !isRecord(value.engines)) fail('DSH_MANIFEST_ENGINES_INVALID')
  const range = value.engines?.dsh
  if (range !== undefined && !declaredRange(range)) fail('DSH_MANIFEST_RANGE_INVALID')
  const peers = []
  if (value.peerDependencies !== undefined) {
    if (!isRecord(value.peerDependencies)) fail('DSH_MANIFEST_PEERS_INVALID')
    for (const [name, version] of Object.entries(value.peerDependencies)) {
      if (!name.startsWith('@deepseek-ai/dsh')) continue
      if (peers.length >= MAX_ITEMS || !packageName(name) || !declaredRange(version)) fail('DSH_MANIFEST_PEERS_INVALID')
      peers.push(Object.freeze({ name, range: version }))
    }
  }

  let bundle = null
  if (dsh?.bundle !== undefined) {
    recognizedObject(dsh.bundle, ['patch', 'platforms', 'listedByDefault'], 'DSH_MANIFEST_BUNDLE_INVALID')
    const raw = dsh.bundle
    bundle = Object.freeze({
      // Path strings are labels only: no realpath, resolving, YAML or I/O.
      declaredPatchPaths: arrayOf(typeof raw.patch === 'string' ? [raw.patch] : raw.patch, packagePath, {
        nonempty: true, reason: 'DSH_MANIFEST_PATCH_INVALID',
      }),
      declaredPlatforms: optionalArray(raw.platforms, v => text(v, 32) && PLATFORM_RE.test(v), {
        nonempty: true, reason: 'DSH_MANIFEST_PLATFORMS_INVALID',
      }),
      listedByDefault: boolOrNull(raw.listedByDefault),
      adaptationRequired: true,
    })
  }
  let client = null
  if (dsh?.client !== undefined) {
    recognizedObject(dsh.client, ['platform', 'inject', 'immediately', 'external'], 'DSH_MANIFEST_CLIENT_INVALID')
    const raw = dsh.client
    if (!text(raw.platform, 32) || !PLATFORM_RE.test(raw.platform)) fail('DSH_MANIFEST_CLIENT_INVALID')
    client = Object.freeze({
      platform: raw.platform,
      informationalPackageDependencies: optionalArray(raw.inject, packageName, { reason: 'DSH_MANIFEST_CLIENT_INJECT_INVALID' }),
      moduleRequests: optionalArray(raw.external, moduleSpecifier, { reason: 'DSH_MANIFEST_CLIENT_EXTERNAL_INVALID' }),
      immediately: boolOrNull(raw.immediately),
      nativeUiAdaptationRequired: true,
    })
  }
  let profile = null
  if (localProfile) {
    recognizedObject(dsh.profile, ['bundles'], 'DSH_MANIFEST_PROFILE_INVALID')
    profile = Object.freeze({
      declaredBundleOrder: optionalArray(dsh.profile.bundles, packageName, { reason: 'DSH_MANIFEST_PROFILE_BUNDLES_INVALID' }),
      adaptationRequired: true,
    })
  }
  if (value.scripts !== undefined && !isRecord(value.scripts)) fail('DSH_MANIFEST_SCRIPTS_INVALID')
  const scripts = INSTALL_LIFECYCLES.filter(name => value.scripts && Object.hasOwn(value.scripts, name))
  const recognized = bundle || profile || client
  return report(unknownDshDeclaration ? 'unsupported' : recognized ? 'recognized-declarations' : 'unknown', 'package-manifest', {
    name: value.name ?? null,
    version: value.version ?? null,
    declaredManifestVersion: dsh?.manifestVersion ?? null,
    declaredDshRange: range ?? null,
    dshPeerRequirements: Object.freeze(peers),
    bundle, client, profile,
    installLifecycleScripts: Object.freeze(scripts),
    reason: unknownDshDeclaration ? 'DSH_MANIFEST_UNKNOWN_DECLARATION' : recognized ? 'DSH_MANIFEST_ADAPTATION_UNVERIFIED' : 'DSH_MANIFEST_ROLE_UNDECLARED',
  })
}

/** Pure, bounded static classification. Callers choose the evidence kind;
 * never infer it from untrusted data. This function never authorizes code. */
export function inspectDshManifestJson(json, { sourceKind = 'package-manifest' } = {}) {
  const kind = sourceKind === 'catalog-entry' ? sourceKind : 'package-manifest'
  try {
    if (!['package-manifest', 'catalog-entry'].includes(sourceKind)) fail('DSH_MANIFEST_SOURCE_KIND_INVALID')
    const value = readJson(json)
    return kind === 'catalog-entry' ? inspectCatalogEntry(value) : inspectPackageManifest(value)
  } catch (error) {
    // Do not echo raw manifest, path, script, exception or secret text.
    return report(error.classification || 'invalid', kind, { reason: error.reason || 'DSH_MANIFEST_INVALID' })
  }
}
