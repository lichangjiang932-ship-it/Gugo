/**
 * Secure remote plugin registry verification & bundle integrity contract.
 *
 * Security invariants:
 * - HTTPS-only registry & bundle URLs (loopback HTTP allowed ONLY via explicit test flag).
 * - Pure-local mode (`PURE_LOCAL_MODE=1`) fails closed before any network I/O.
 * - Every catalog MUST carry a valid Ed25519 signature verified against an
 *   explicitly pinned trusted publisher public key (`ed25519-<base64url>`).
 * - `INSTALLED_BY_DEFAULT` is forbidden: remote registries can never auto-install.
 * - Every downloaded bundle MUST match the exact SHA-256 `packageDigest` in
 *   constant time before JSON parsing or file materialization.
 */
import {
  createHash,
  createPublicKey,
  sign as signDetached,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto'

import { PLUGIN_TYPES, validateManifest } from './pluginManifest.js'

export const REMOTE_PLUGIN_REGISTRY_SCHEMA_VERSION = 1
export const REMOTE_PLUGIN_BUNDLE_SCHEMA_VERSION = 1
export const MAX_REMOTE_CATALOG_BYTES = 256 * 1024
export const MAX_REMOTE_BUNDLE_BYTES = 2 * 1024 * 1024
export const MAX_REMOTE_BUNDLE_FILES = 32
const MAX_CATALOG_ENTRIES = 512

const ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/u
const SHA256_RE = /^sha256-[a-f0-9]{64}$/u
const PUBLIC_KEY_RE = /^ed25519-([A-Za-z0-9_-]{43})$/u
const SIGNATURE_RE = /^[A-Za-z0-9_-]{86}$/u
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const ALLOWED_PLUGIN_TYPES = new Set(PLUGIN_TYPES)
const ALLOWED_INSTALL_POLICIES = new Set(['AVAILABLE', 'NOT_AVAILABLE'])

export function registryError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode, retryable: false })
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function boundedString(value, label, maxLength, pattern = null) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxLength
    || (pattern && !pattern.test(value))) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', `${label} is invalid`)
  }
  return value
}

export function digestSha256(bytes) {
  return `sha256-${createHash('sha256').update(bytes).digest('hex')}`
}

export function decodeEd25519PublicKey(value) {
  const match = PUBLIC_KEY_RE.exec(String(value || ''))
  if (!match) {
    throw registryError('PLUGIN_PUBLISHER_IDENTITY_INVALID', 'publisher public key must be ed25519-<base64url>')
  }
  const raw = Buffer.from(match[1], 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== match[1]) {
    throw registryError('PLUGIN_PUBLISHER_IDENTITY_INVALID', 'publisher public key encoding is invalid')
  }
  return raw
}

export function validateRemoteRegistryUrl(rawUrl, { allowLoopbackForTest = false } = {}) {
  const trimmed = String(rawUrl || '').trim()
  if (!trimmed || trimmed.length > 512) {
    throw registryError('PLUGIN_REGISTRY_URL_INVALID', 'registry URL must be a non-empty URL <= 512 chars')
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw registryError('PLUGIN_REGISTRY_URL_INVALID', 'registry URL is malformed')
  }
  if (parsed.username || parsed.password) {
    throw registryError('PLUGIN_REGISTRY_URL_FORBIDDEN', 'registry URL must not contain credentials', 403)
  }
  const isLoopbackHttp = allowLoopbackForTest
    && parsed.protocol === 'http:'
    && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  if (parsed.protocol !== 'https:' && !isLoopbackHttp) {
    throw registryError('PLUGIN_REGISTRY_URL_FORBIDDEN', 'remote plugin registry URLs must use https://', 403)
  }
  return parsed.toString()
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => a.localeCompare(b, 'en'))
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function normalizeCatalogEntry(raw, { allowLoopbackForTest = false } = {}) {
  if (!isPlainObject(raw)) throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'catalog entry must be an object')
  const id = boundedString(raw.id, 'entry.id', 80, ID_RE)
  const version = boundedString(raw.version, 'entry.version', 128)
  const type = boundedString(raw.type, 'entry.type', 40)
  if (!ALLOWED_PLUGIN_TYPES.has(type)) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', `unsupported plugin type: ${type}`)
  }
  const name = boundedString(raw.name, 'entry.name', 120)
  const description = typeof raw.description === 'string' && raw.description.length <= 2_000
    ? raw.description
    : ''
  const category = boundedString(raw.category || type, 'entry.category', 80)
  const packageDigest = boundedString(raw.packageDigest, 'entry.packageDigest', 71, SHA256_RE)
  const bundleUrl = validateRemoteRegistryUrl(raw.bundleUrl, { allowLoopbackForTest })
  const policy = raw.policy
  if (!isPlainObject(policy)) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'entry.policy must be an object')
  }
  if (policy.installation === 'INSTALLED_BY_DEFAULT') {
    throw registryError(
      'PLUGIN_REGISTRY_AUTO_INSTALL_FORBIDDEN',
      'remote registries cannot request automatic installation',
    )
  }
  if (!ALLOWED_INSTALL_POLICIES.has(policy.installation)) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'entry.policy.installation is invalid')
  }
  return Object.freeze({
    id,
    version,
    type,
    name,
    description,
    category,
    packageDigest,
    bundleUrl,
    policy: Object.freeze({ installation: policy.installation }),
  })
}

function normalizeCatalogPayload(raw, options) {
  if (!isPlainObject(raw)) throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'catalog must be a JSON object')
  if (raw.schemaVersion !== REMOTE_PLUGIN_REGISTRY_SCHEMA_VERSION) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'unsupported remote registry schemaVersion')
  }
  const registry = raw.registry
  if (!isPlainObject(registry)) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'catalog.registry must be an object')
  }
  const publisher = raw.publisher
  if (!isPlainObject(publisher)) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'catalog.publisher must be an object')
  }
  if (!Array.isArray(raw.plugins) || raw.plugins.length < 1 || raw.plugins.length > MAX_CATALOG_ENTRIES) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'catalog.plugins must be a non-empty array <= 512 entries')
  }
  const seen = new Set()
  const plugins = raw.plugins.map((entry) => {
    const normalized = normalizeCatalogEntry(entry, options)
    const key = `${normalized.id}@${normalized.version}`
    if (seen.has(key)) throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', `duplicate catalog entry: ${key}`)
    seen.add(key)
    return normalized
  })
  return Object.freeze({
    schemaVersion: REMOTE_PLUGIN_REGISTRY_SCHEMA_VERSION,
    registry: Object.freeze({
      name: boundedString(registry.name, 'registry.name', 80),
      displayName: boundedString(registry.displayName, 'registry.displayName', 120),
    }),
    publisher: Object.freeze({
      id: boundedString(publisher.id, 'publisher.id', 80, ID_RE),
      displayName: boundedString(publisher.displayName, 'publisher.displayName', 120),
      keyId: boundedString(publisher.keyId, 'publisher.keyId', 71, SHA256_RE),
    }),
    plugins: Object.freeze(plugins),
  })
}

export function signRemotePluginRegistryCatalog({ catalog, privateKey }) {
  const canonical = canonicalJson(catalog)
  const signature = signDetached(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64url')
  return Object.freeze({ ...catalog, signature })
}

export function verifyRemotePluginRegistryCatalog({
  payload,
  trustedPublisherKeys = {},
  allowLoopbackForTest = false,
}) {
  if (!isPlainObject(payload)) {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'remote catalog payload must be a JSON object')
  }
  const signatureText = String(payload.signature || '')
  if (!SIGNATURE_RE.test(signatureText)) {
    throw registryError('PLUGIN_REGISTRY_SIGNATURE_INVALID', 'remote catalog signature encoding is invalid', 403)
  }
  const signatureBytes = Buffer.from(signatureText, 'base64url')
  if (signatureBytes.length !== 64 || signatureBytes.toString('base64url') !== signatureText) {
    throw registryError('PLUGIN_REGISTRY_SIGNATURE_INVALID', 'remote catalog signature length is invalid', 403)
  }
  const unsigned = { ...payload }
  delete unsigned.signature
  const catalog = normalizeCatalogPayload(unsigned, { allowLoopbackForTest })

  const pinnedPublicKey = trustedPublisherKeys?.[catalog.publisher.id]
  if (!pinnedPublicKey) {
    throw registryError(
      'PLUGIN_REGISTRY_UNTRUSTED_PUBLISHER',
      `publisher ${catalog.publisher.id} is not pinned in trusted publisher keys`,
      403,
    )
  }
  const pubBytes = decodeEd25519PublicKey(pinnedPublicKey)
  const expectedKeyId = digestSha256(pubBytes)
  const actualBuf = Buffer.from(catalog.publisher.keyId, 'utf8')
  const expectedBuf = Buffer.from(expectedKeyId, 'utf8')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw registryError('PLUGIN_PUBLISHER_IDENTITY_MISMATCH', 'publisher keyId does not match pinned public key', 403)
  }
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]),
    format: 'der',
    type: 'spki',
  })
  const canonical = canonicalJson(unsigned)
  const valid = verifySignature(null, Buffer.from(canonical, 'utf8'), publicKey, signatureBytes)
  if (!valid) {
    throw registryError('PLUGIN_REGISTRY_SIGNATURE_INVALID', 'remote catalog Ed25519 signature verification failed', 403)
  }
  return Object.freeze({
    ...catalog,
    verified: true,
    catalogDigest: digestSha256(Buffer.from(canonical, 'utf8')),
  })
}

export function validateRemotePluginBundle({
  rawBytes,
  expectedPackageDigest,
  expectedPluginId,
  expectedVersion,
  expectedType,
}) {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(String(rawBytes || ''), 'utf8')
  if (buf.length === 0 || buf.length > MAX_REMOTE_BUNDLE_BYTES) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_TOO_LARGE', 'remote plugin bundle exceeds 2MB limit', 413)
  }
  const actualDigest = digestSha256(buf)
  const expected = String(expectedPackageDigest || '').trim().toLowerCase()
  if (!SHA256_RE.test(expected)) {
    throw registryError('PLUGIN_REGISTRY_DIGEST_INVALID', 'expectedPackageDigest must be sha256-<hex>')
  }
  if (!timingSafeEqual(Buffer.from(actualDigest, 'utf8'), Buffer.from(expected, 'utf8'))) {
    throw registryError(
      'PLUGIN_REGISTRY_DIGEST_MISMATCH',
      `downloaded bundle digest ${actualDigest} does not match expected ${expected}`,
      403,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(buf.toString('utf8'))
  } catch {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', 'remote plugin bundle must be valid JSON')
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== REMOTE_PLUGIN_BUNDLE_SCHEMA_VERSION
    || !isPlainObject(parsed.files)) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', 'remote plugin bundle schema is invalid')
  }
  const entries = Object.entries(parsed.files)
  if (entries.length < 2 || entries.length > MAX_REMOTE_BUNDLE_FILES) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', 'remote plugin bundle file count is invalid')
  }
  const files = {}
  for (const [relPath, content] of entries) {
    if (typeof relPath !== 'string' || !relPath || relPath.length > 200
      || relPath.includes('\0') || relPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relPath)
      || relPath.includes('\\') || relPath.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
      throw registryError('PLUGIN_REGISTRY_BUNDLE_PATH_INVALID', `unsafe bundle file path: ${relPath}`, 403)
    }
    if (typeof content !== 'string') {
      throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', `bundle file ${relPath} must be UTF-8 string`)
    }
    files[relPath] = content
  }
  if (!Object.hasOwn(files, 'plugin.json')) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', 'remote plugin bundle must include plugin.json')
  }
  let manifestJson
  try {
    manifestJson = JSON.parse(files['plugin.json'])
  } catch {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', 'bundle plugin.json must be valid JSON')
  }
  const validated = validateManifest(manifestJson)
  if (!validated.ok) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', `bundle manifest invalid: ${validated.errors.join('; ')}`)
  }
  if (expectedPluginId && validated.manifest.id !== expectedPluginId) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_IDENTITY_MISMATCH', 'bundle plugin.id does not match catalog entry', 403)
  }
  if (expectedVersion && validated.manifest.version !== expectedVersion) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_IDENTITY_MISMATCH', 'bundle version does not match catalog entry', 403)
  }
  if (expectedType && validated.manifest.type !== expectedType) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_IDENTITY_MISMATCH', 'bundle type does not match catalog entry', 403)
  }
  if (!Object.hasOwn(files, validated.manifest.entry)) {
    throw registryError('PLUGIN_REGISTRY_BUNDLE_INVALID', `bundle missing declared entry: ${validated.manifest.entry}`)
  }
  return Object.freeze({
    manifest: validated.manifest,
    files: Object.freeze(files),
    packageDigest: actualDigest,
  })
}
