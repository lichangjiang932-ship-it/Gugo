/**
 * Remote plugin registry sync & transactional install service.
 *
 * All network fetches go through `fetchSafeOutbound` (DNS-pinned, SSRF-guarded,
 * pure-local-mode enforced) unless a test explicitly injects `fetchImpl`.
 * Every catalog must pass Ed25519 verification against a caller/env-pinned
 * publisher public key, and every downloaded bundle must pass exact SHA-256
 * digest verification before staging into `importLocalPluginPackage`.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  MAX_REMOTE_BUNDLE_BYTES,
  MAX_REMOTE_CATALOG_BYTES,
  registryError,
  validateRemotePluginBundle,
  validateRemoteRegistryUrl,
  verifyRemotePluginRegistryCatalog,
} from '../plugins/remotePluginRegistry.js'
import { fetchSafeOutbound, isPureLocalModeEnabled } from '../utils/outboundNetworkGuard.js'
import { importLocalPluginPackage } from './localPluginPackageService.js'

const FETCH_TIMEOUT_MS = 15_000
const syncedRegistries = new Map()

function parseTrustedPublisherKeys(raw) {
  const text = String(raw || '').trim()
  if (!text) return {}
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      return Object.fromEntries(
        Object.entries(parsed).map(([k, v]) => [String(k).trim(), String(v || '').trim()]),
      )
    } catch {
      return {}
    }
  }
  const map = {}
  for (const part of text.split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const id = part.slice(0, eq).trim()
    const key = part.slice(eq + 1).trim()
    if (id && key) map[id] = key
  }
  return map
}

export function listConfiguredRemoteRegistries(env = process.env) {
  const rawUrls = String(env?.GUGO_PLUGIN_REGISTRY_URLS || '').trim()
  const urls = rawUrls
    ? rawUrls.split(',').map((item) => item.trim()).filter(Boolean)
    : []
  const trustedPublisherKeys = parseTrustedPublisherKeys(env?.GUGO_PLUGIN_REGISTRY_TRUSTED_KEYS)
  return Object.freeze({
    urls: Object.freeze(urls),
    trustedPublisherKeys: Object.freeze(trustedPublisherKeys),
    offlineBlocked: isPureLocalModeEnabled(env),
  })
}

async function readBoundedResponseBytes(response, maxBytes, code) {
  if (!response?.ok) {
    throw registryError(
      'PLUGIN_REGISTRY_FETCH_FAILED',
      `remote registry responded with HTTP ${response?.status ?? 'error'}`,
      502,
    )
  }
  const declaredLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw registryError(code, `remote registry payload exceeds ${maxBytes} bytes`, 413)
  }
  const arrayBuffer = await response.arrayBuffer()
  const bytes = Buffer.from(arrayBuffer)
  if (bytes.length > maxBytes) {
    throw registryError(code, `remote registry payload exceeds ${maxBytes} bytes`, 413)
  }
  return bytes
}

async function fetchRemoteBytes(url, {
  maxBytes,
  oversizeCode,
  fetchImpl = null,
  env = process.env,
  allowLoopbackForTest = false,
}) {
  if (isPureLocalModeEnabled(env)) {
    throw registryError(
      'PLUGIN_REGISTRY_OFFLINE_BLOCKED',
      'remote plugin registry access is blocked in pure-local mode',
      403,
    )
  }
  const validatedUrl = validateRemoteRegistryUrl(url, { allowLoopbackForTest })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const init = {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    }
    const response = fetchImpl
      ? await fetchImpl(validatedUrl, init)
      : await fetchSafeOutbound(validatedUrl, init, {
          env,
          allowLoopback: allowLoopbackForTest,
          timeoutMs: FETCH_TIMEOUT_MS,
        })
    return await readBoundedResponseBytes(response, maxBytes, oversizeCode)
  } catch (error) {
    if (error?.code?.startsWith('PLUGIN_')) throw error
    if (error?.code === 'OUTBOUND_NETWORK_BLOCKED' || error?.statusCode === 403) {
      throw registryError('PLUGIN_REGISTRY_URL_FORBIDDEN', error.message || 'outbound request blocked', 403)
    }
    throw registryError(
      'PLUGIN_REGISTRY_FETCH_FAILED',
      `failed to fetch remote plugin registry: ${error?.message || String(error)}`,
      502,
    )
  } finally {
    clearTimeout(timer)
  }
}

export async function syncRemotePluginRegistry({
  registryUrl,
  trustedPublisherKeys = null,
  fetchImpl = null,
  env = process.env,
  allowLoopbackForTest = false,
} = {}) {
  const configured = listConfiguredRemoteRegistries(env)
  const keys = trustedPublisherKeys || configured.trustedPublisherKeys
  const normalizedUrl = validateRemoteRegistryUrl(registryUrl, { allowLoopbackForTest })
  const rawBytes = await fetchRemoteBytes(normalizedUrl, {
    maxBytes: MAX_REMOTE_CATALOG_BYTES,
    oversizeCode: 'PLUGIN_REGISTRY_CATALOG_TOO_LARGE',
    fetchImpl,
    env,
    allowLoopbackForTest,
  })
  let payload
  try {
    payload = JSON.parse(rawBytes.toString('utf8'))
  } catch {
    throw registryError('PLUGIN_REGISTRY_CATALOG_INVALID', 'remote registry catalog is not valid JSON')
  }
  const verified = verifyRemotePluginRegistryCatalog({
    payload,
    trustedPublisherKeys: keys,
    allowLoopbackForTest,
  })
  const record = Object.freeze({
    registryUrl: normalizedUrl,
    syncedAt: Date.now(),
    catalog: verified,
  })
  syncedRegistries.set(normalizedUrl, record)
  return record
}

export function listSyncedRemoteRegistries({ env = process.env } = {}) {
  const configured = listConfiguredRemoteRegistries(env)
  return Object.freeze({
    configuredUrls: configured.urls,
    trustedPublisherIds: Object.freeze(Object.keys(configured.trustedPublisherKeys).sort()),
    offlineBlocked: configured.offlineBlocked,
    registries: Object.freeze([...syncedRegistries.values()]),
  })
}

function materializeBundleFiles(stageDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const target = path.resolve(stageDir, ...relPath.split('/'))
    const relative = path.relative(stageDir, target)
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw registryError('PLUGIN_REGISTRY_BUNDLE_PATH_INVALID', `unsafe staged path: ${relPath}`, 403)
    }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    fs.writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 })
  }
}

export async function installRemoteRegistryPlugin({
  registryUrl,
  pluginId,
  version,
  expectedPackageDigest,
  expectedRevision,
  replace = false,
  trustedPublisherKeys = null,
  fetchImpl = null,
  env = process.env,
  importPackageFn = importLocalPluginPackage,
  allowLoopbackForTest = false,
} = {}) {
  const normalizedUrl = validateRemoteRegistryUrl(registryUrl, { allowLoopbackForTest })
  let synced = syncedRegistries.get(normalizedUrl)
  if (!synced) {
    synced = await syncRemotePluginRegistry({
      registryUrl: normalizedUrl,
      trustedPublisherKeys,
      fetchImpl,
      env,
      allowLoopbackForTest,
    })
  }
  const entry = synced.catalog.plugins.find((item) => (
    item.id === String(pluginId || '').trim()
    && (!version || item.version === String(version).trim())
  ))
  if (!entry) {
    throw registryError('PLUGIN_REGISTRY_ENTRY_NOT_FOUND', `plugin ${pluginId} not found in registry`, 404)
  }
  if (entry.policy.installation !== 'AVAILABLE') {
    throw registryError('PLUGIN_REGISTRY_ENTRY_UNAVAILABLE', `plugin ${entry.id} is not available for installation`, 403)
  }
  const digestToVerify = String(expectedPackageDigest || entry.packageDigest).trim().toLowerCase()
  if (digestToVerify !== entry.packageDigest) {
    throw registryError(
      'PLUGIN_REGISTRY_DIGEST_MISMATCH',
      'requested packageDigest does not match signed registry catalog',
      403,
    )
  }
  const bundleBytes = await fetchRemoteBytes(entry.bundleUrl, {
    maxBytes: MAX_REMOTE_BUNDLE_BYTES,
    oversizeCode: 'PLUGIN_REGISTRY_BUNDLE_TOO_LARGE',
    fetchImpl,
    env,
    allowLoopbackForTest,
  })
  const verifiedBundle = validateRemotePluginBundle({
    rawBytes: bundleBytes,
    expectedPackageDigest: digestToVerify,
    expectedPluginId: entry.id,
    expectedVersion: entry.version,
    expectedType: entry.type,
  })
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-remote-plugin-'))
  try {
    materializeBundleFiles(stageDir, verifiedBundle.files)
    const installed = await importPackageFn({
      sourceDirectory: stageDir,
      expectedRevision,
      replace,
      expectedPluginId: entry.id,
    })
    return Object.freeze({
      registryUrl: normalizedUrl,
      publisher: synced.catalog.publisher,
      entry,
      packageDigest: verifiedBundle.packageDigest,
      installed,
    })
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true })
  }
}

export function _resetRemotePluginRegistriesForTests() {
  syncedRegistries.clear()
}
