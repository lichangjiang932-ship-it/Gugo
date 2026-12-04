import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-plugin-ecosystem-'))
const pluginRoot = path.join(tempDir, 'plugins')
const managedRoot = path.join(tempDir, 'managed-plugins')
process.env.APP_DB_PATH = path.join(tempDir, 'app.db')
process.env.AUTH_MODE = 'local'
process.env.CREDENTIAL_ENCRYPTION_KEY = 'b'.repeat(64)

const { closeDb, getDb } = await import('../server/db.js')
const { bootstrapAuth } = await import('../server/adapters/authAccount.js')
const {
  _resetForTests,
  _resetRuntimePluginsForTests,
  initPlugins,
} = await import('../server/plugins/pluginRegistry.js')
const {
  digestSha256,
  signRemotePluginRegistryCatalog,
  validateRemotePluginBundle,
  verifyRemotePluginRegistryCatalog,
} = await import('../server/plugins/remotePluginRegistry.js')
const {
  _resetRemotePluginRegistriesForTests,
  installRemoteRegistryPlugin,
  syncRemotePluginRegistry,
} = await import('../server/services/remotePluginRegistryService.js')
const {
  disableRuntimePlugin,
  enableRuntimePlugin,
  listRuntimePluginInventory,
  reloadRuntimePlugin,
  restoreEnabledRuntimePlugins,
} = await import('../server/services/runtimePluginControlService.js')
const {
  getActivePluginResource,
  listActivePluginResources,
} = await import('../server/services/runtimePluginResourceActivation.js')
const {
  createLocalPluginPackageService,
} = await import('../server/services/localPluginPackageService.js')
const { handlePluginRequest } = await import('../server/routes/pluginRoutes.js')

function writePluginDir(id, manifest, entryContent, extraFiles = {}) {
  const dir = path.join(pluginRoot, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2))
  fs.writeFileSync(path.join(dir, manifest.entry), entryContent)
  for (const [rel, content] of Object.entries(extraFiles)) {
    const target = path.join(dir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

function makeEd25519Publisher(publisherId = 'gugo-official') {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const rawPub = spki.subarray(spki.length - 32)
  const publicKeyStr = `ed25519-${rawPub.toString('base64url')}`
  const keyId = digestSha256(rawPub)
  return {
    publisher: { id: publisherId, displayName: 'Gugo Official', keyId },
    publicKeyStr,
    privateKey,
  }
}

async function enableWithApproval(pluginId) {
  try {
    return await enableRuntimePlugin(pluginId)
  } catch (err) {
    assert.equal(err?.code, 'PLUGIN_PERMISSION_APPROVAL_REQUIRED')
    return enableRuntimePlugin(pluginId, {
      permissionApproval: err.permissionApproval.approvalDigest,
    })
  }
}

async function reloadWithApproval(pluginId) {
  try {
    return await reloadRuntimePlugin(pluginId)
  } catch (err) {
    assert.equal(err?.code, 'PLUGIN_PERMISSION_APPROVAL_REQUIRED')
    return reloadRuntimePlugin(pluginId, {
      permissionApproval: err.permissionApproval.approvalDigest,
    })
  }
}

async function callPluginRoute({ method = 'GET', url, token, body = null, env = { AUTH_MODE: 'local' } }) {
  const rawBody = body === null ? '' : JSON.stringify(body)
  let status = 200
  const headers = {}
  let responseText = ''
  const req = {
    method,
    url,
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== null ? { 'content-type': 'application/json' } : {}),
    },
    async *[Symbol.asyncIterator]() {
      if (rawBody) yield Buffer.from(rawBody, 'utf8')
    },
  }
  const res = {
    setHeader(k, v) { headers[k.toLowerCase()] = v },
    writeHead(code, extra = {}) {
      status = code
      for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v
    },
    end(chunk = '') { responseText += String(chunk || '') },
  }
  await handlePluginRequest(req, res, { env })
  return { status, headers, body: responseText ? JSON.parse(responseText) : null }
}

test.beforeEach(async () => {
  await _resetRuntimePluginsForTests()
  _resetForTests()
  _resetRemotePluginRegistriesForTests()
  fs.rmSync(pluginRoot, { recursive: true, force: true })
  fs.rmSync(managedRoot, { recursive: true, force: true })
  fs.mkdirSync(pluginRoot, { recursive: true })
  fs.mkdirSync(managedRoot, { recursive: true })
  const db = getDb()
  db.exec('DROP TRIGGER IF EXISTS trg_runtime_plugin_releases_immutable_delete')
  db.prepare('DELETE FROM runtime_plugin_states').run()
  db.prepare('DELETE FROM runtime_plugin_releases').run()
  db.prepare('DELETE FROM runtime_plugin_permission_grants').run()
  db.prepare('DELETE FROM sessions').run()
  db.prepare('DELETE FROM users').run()
  db.prepare("DELETE FROM meta WHERE key = 'local_auth_owner_user_id'").run()
  bootstrapAuth({ env: { AUTH_MODE: 'local' } })
})

test.after(async () => {
  await _resetRuntimePluginsForTests()
  closeDb()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

test('all 6 plugin types support enable, hot-reload, disable, resource query, and startup restore', async () => {
  writePluginDir('theme-solar', {
    id: 'theme-solar', name: 'Solar Theme', version: '1.0.0', type: 'ppt-theme', entry: 'theme.json',
  }, JSON.stringify({ palette: { bg: '#fffaf2', accent: '#d85f36' } }))

  writePluginDir('prompt-review', {
    id: 'prompt-review', name: 'Code Review Prompt', version: '1.0.0', type: 'prompt-template', entry: 'prompt.md',
  }, '# Review Checklist\nCheck edge cases and error handling.')

  writePluginDir('assets-brand', {
    id: 'assets-brand', name: 'Brand Assets', version: '1.0.0', type: 'asset-pack', entry: 'manifest.json',
  }, JSON.stringify({ assets: [{ name: 'logo', path: 'img/logo.svg' }] }), {
    'img/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  })

  writePluginDir('agent-sec', {
    id: 'agent-sec', name: 'Security Reviewer', version: '1.0.0', type: 'agent-template', entry: 'agent.json',
  }, JSON.stringify({ name: 'SecOps', systemPrompt: 'Audit all trust boundaries carefully.' }))

  writePluginDir('skill-sql', {
    id: 'skill-sql', name: 'SQL Skill Pack', version: '1.0.0', type: 'skill-bundle', entry: 'SKILL.md',
  }, '---\nname: sql-helper\n---\n# SQL Helper\nAlways parameterize queries.')

  writePluginDir('xform-upper', {
    id: 'xform-upper', name: 'Upper Transformer', version: '1.0.0', type: 'transformer', entry: 'index.js',
  }, 'function transform(input) { return String(input ?? "").toUpperCase() }')

  const loaded = initPlugins({ rootDir: pluginRoot, silent: true })
  assert.equal(loaded.errors.length, 0)
  assert.equal(loaded.plugins.length, 6)

  const inventory = listRuntimePluginInventory()
  assert.equal(inventory.length, 6)
  for (const item of inventory) {
    assert.equal(item.controllable, true, `${item.id} should be controllable`)
    assert.equal(item.active, false)
  }

  for (const id of ['theme-solar', 'prompt-review', 'assets-brand', 'agent-sec', 'skill-sql', 'xform-upper']) {
    const enabled = await enableWithApproval(id)
    assert.equal(enabled.active, true, `${id} should be active`)
    assert.equal(enabled.enabled, true)
  }

  assert.equal(listActivePluginResources().length, 5)
  assert.equal(getActivePluginResource('theme-solar').data.palette.accent, '#d85f36')
  assert.equal(getActivePluginResource('agent-sec').data.name, 'SecOps')

  // Verify HTTP endpoint exposes active resources filtered by type
  const owner = bootstrapAuth({ env: { AUTH_MODE: 'local' } })
  const routeRes = await callPluginRoute({
    url: '/api/plugins/runtime/resources?type=ppt-theme',
    token: owner.token,
  })
  assert.equal(routeRes.status, 200)
  assert.equal(routeRes.body.resources.length, 1)
  assert.equal(routeRes.body.resources[0].pluginId, 'theme-solar')

  // Hot-reload a declarative resource plugin
  fs.writeFileSync(
    path.join(pluginRoot, 'theme-solar', 'theme.json'),
    JSON.stringify({ palette: { bg: '#101418', accent: '#38bdf8' } }),
  )
  const reloaded = await reloadWithApproval('theme-solar')
  assert.equal(reloaded.active, true)
  assert.equal(getActivePluginResource('theme-solar').data.palette.accent, '#38bdf8')

  // Simulate process restart and verify startup restore brings all 6 back online
  await _resetRuntimePluginsForTests()
  assert.equal(listActivePluginResources().length, 0)
  const restored = await restoreEnabledRuntimePlugins({ env: { AUTH_MODE: 'local' } })
  assert.equal(restored.length, 6)
  assert.equal(restored.every((r) => r.ok === true), true)
  assert.equal(listActivePluginResources().length, 5)
  assert.equal(getActivePluginResource('theme-solar').data.palette.accent, '#38bdf8')

  // Disable one declarative resource plugin cleanly
  const disabled = await disableRuntimePlugin('prompt-review')
  assert.equal(disabled.active, false)
  assert.equal(getActivePluginResource('prompt-review'), null)
  assert.equal(listActivePluginResources().length, 4)
})

test('declarative resource activation rejects malformed payloads and escaping asset paths', async () => {
  writePluginDir('bad-theme', {
    id: 'bad-theme', name: 'Bad Theme', version: '1.0.0', type: 'ppt-theme', entry: 'theme.json',
  }, '{ invalid json')

  writePluginDir('bad-assets', {
    id: 'bad-assets', name: 'Bad Assets', version: '1.0.0', type: 'asset-pack', entry: 'manifest.json',
  }, JSON.stringify({ assets: ['../escape.txt'] }))

  initPlugins({ rootDir: pluginRoot, silent: true })

  await assert.rejects(() => enableWithApproval('bad-theme'), (err) => (
    err?.code === 'PLUGIN_ACTIVATION_VALIDATION_FAILED'
  ))
  await assert.rejects(() => enableWithApproval('bad-assets'), (err) => (
    err?.code === 'PLUGIN_ACTIVATION_VALIDATION_FAILED'
  ))
})

test('remote plugin registry enforces Ed25519 signature, HTTPS, pure-local guard, digest match, and transactional install', async () => {
  const { publisher, publicKeyStr, privateKey } = makeEd25519Publisher('gugo-official')
  const trustedPublisherKeys = { [publisher.id]: publicKeyStr }

  const bundlePayload = JSON.stringify({
    schemaVersion: 1,
    files: {
      'plugin.json': JSON.stringify({
        id: 'remote-nord-theme',
        name: 'Remote Nord Theme',
        version: '1.2.0',
        type: 'ppt-theme',
        entry: 'theme.json',
        description: 'Signed remote PPT theme',
      }),
      'theme.json': JSON.stringify({ palette: { bg: '#2e3440', accent: '#88c0d0' } }),
    },
  })
  const bundleDigest = digestSha256(Buffer.from(bundlePayload, 'utf8'))

  const catalog = {
    schemaVersion: 1,
    registry: { name: 'gugo-community', displayName: 'Gugo Community Registry' },
    publisher,
    plugins: [{
      id: 'remote-nord-theme',
      version: '1.2.0',
      type: 'ppt-theme',
      name: 'Remote Nord Theme',
      description: 'Signed remote PPT theme',
      category: 'ppt-theme',
      packageDigest: bundleDigest,
      bundleUrl: 'https://registry.example.test/bundles/remote-nord-theme-1.2.0.json',
      policy: { installation: 'AVAILABLE' },
    }],
  }
  const signedCatalog = signRemotePluginRegistryCatalog({ catalog, privateKey })

  // 1. Tampered signature rejected
  assert.throws(() => verifyRemotePluginRegistryCatalog({
    payload: { ...signedCatalog, registry: { ...catalog.registry, name: 'tampered' } },
    trustedPublisherKeys,
  }), (err) => err?.code === 'PLUGIN_REGISTRY_SIGNATURE_INVALID')

  // 2. Untrusted publisher rejected
  assert.throws(() => verifyRemotePluginRegistryCatalog({
    payload: signedCatalog,
    trustedPublisherKeys: {},
  }), (err) => err?.code === 'PLUGIN_REGISTRY_UNTRUSTED_PUBLISHER')

  // 3. Auto-install forbidden
  const autoCatalog = signRemotePluginRegistryCatalog({
    catalog: {
      ...catalog,
      plugins: [{ ...catalog.plugins[0], policy: { installation: 'INSTALLED_BY_DEFAULT' } }],
    },
    privateKey,
  })
  assert.throws(() => verifyRemotePluginRegistryCatalog({
    payload: autoCatalog,
    trustedPublisherKeys,
  }), (err) => err?.code === 'PLUGIN_REGISTRY_AUTO_INSTALL_FORBIDDEN')

  // 4. Zip-slip / path traversal in bundle rejected
  const evilBundle = JSON.stringify({
    schemaVersion: 1,
    files: {
      'plugin.json': JSON.stringify({ id: 'evil', name: 'Evil', version: '1.0.0', type: 'ppt-theme', entry: 't.json' }),
      '../escape.json': '{}',
    },
  })
  assert.throws(() => validateRemotePluginBundle({
    rawBytes: Buffer.from(evilBundle, 'utf8'),
    expectedPackageDigest: digestSha256(Buffer.from(evilBundle, 'utf8')),
  }), (err) => err?.code === 'PLUGIN_REGISTRY_BUNDLE_PATH_INVALID')

  // 5. Pure-local mode blocks sync fail-closed
  await assert.rejects(() => syncRemotePluginRegistry({
    registryUrl: 'https://registry.example.test/index.json',
    trustedPublisherKeys,
    env: { GUGO_PURE_LOCAL_MODE: '1' },
  }), (err) => err?.code === 'PLUGIN_REGISTRY_OFFLINE_BLOCKED')

  // 6. Plain HTTP rejected
  await assert.rejects(() => syncRemotePluginRegistry({
    registryUrl: 'http://registry.example.test/index.json',
    trustedPublisherKeys,
    env: {},
  }), (err) => err?.code === 'PLUGIN_REGISTRY_URL_FORBIDDEN')

  // 7. Full end-to-end sync -> digest verify -> transactional install -> enable -> query resource
  const fakeFetch = async (url) => {
    if (url === 'https://registry.example.test/index.json') {
      return new Response(JSON.stringify(signedCatalog), { status: 200 })
    }
    if (url === 'https://registry.example.test/bundles/remote-nord-theme-1.2.0.json') {
      return new Response(bundlePayload, { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  initPlugins({ rootDir: pluginRoot, managedRootDir: managedRoot, includeManaged: true, silent: true })
  const pkgService = createLocalPluginPackageService()
  const beforeStore = await pkgService.listLocalPluginPackages()

  const synced = await syncRemotePluginRegistry({
    registryUrl: 'https://registry.example.test/index.json',
    trustedPublisherKeys,
    fetchImpl: fakeFetch,
    env: {},
  })
  assert.equal(synced.catalog.verified, true)
  assert.equal(synced.catalog.plugins.length, 1)

  const installResult = await installRemoteRegistryPlugin({
    registryUrl: 'https://registry.example.test/index.json',
    pluginId: 'remote-nord-theme',
    version: '1.2.0',
    expectedPackageDigest: bundleDigest,
    expectedRevision: beforeStore.store.revision,
    trustedPublisherKeys,
    fetchImpl: fakeFetch,
    env: {},
    importPackageFn: (req) => pkgService.importLocalPluginPackage(req),
  })
  assert.equal(installResult.packageDigest, bundleDigest)
  assert.equal(installResult.installed.result.package.pluginId, 'remote-nord-theme')
  // Installed remote plugin must NEVER auto-activate without owner approval
  assert.equal(getActivePluginResource('remote-nord-theme'), null)

  // Now explicitly approve & enable the installed remote plugin
  const enabled = await enableWithApproval('remote-nord-theme')
  assert.equal(enabled.active, true)
  assert.equal(enabled.type, 'ppt-theme')
  assert.equal(getActivePluginResource('remote-nord-theme').data.palette.accent, '#88c0d0')
})
