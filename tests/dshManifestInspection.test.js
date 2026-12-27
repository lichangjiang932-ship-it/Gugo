import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DSH_MANIFEST_INSPECTION_BASIS,
  DSH_MANIFEST_JSON_MAX_BYTES,
  inspectDshManifestJson,
} from '../server/plugins/dsh/manifestInspection.js'

const inspect = (value, options) => inspectDshManifestJson(JSON.stringify(value), options)
const base = {
  name: '@example/dsh-test',
  version: '1.2.3-rc.5+build.1',
}
const checkUntrusted = (result) => {
  assert.equal(result.trust, 'unverified')
  assert.equal(result.compatibility, 'unverified')
  assert.equal(result.executable, false)
  assert.equal(result.tools, 'unknown')
  assert.equal(result.services, 'unknown')
  assert.equal(result.basis.commit, '9c2670d3bce5275e0d1610272958121af87787bb')
}

test('catalog projection remains catalog-only even when spoofing a package manifest', () => {
  const result = inspect({
    ...base, dshRange: '^0.2.2', category: 'tools', installSpec: 'file:///secret',
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }, { sourceKind: 'catalog-entry' })
  assert.equal(result.classification, 'catalog-only')
  assert.equal(result.name, base.name)
  assert.equal(result.declaredDshRange, '^0.2.2')
  assert.equal(result.bundle, null)
  assert.equal(result.client, null)
  assert.equal(result.profile, null)
  assert.equal(JSON.stringify(result).includes('file:///secret'), false)
  checkUntrusted(result)
})

test('pinned public bundle/client declarations are projected; never infer tools or services', () => {
  const result = inspect({
    ...base,
    engines: { dsh: '>=0.2.0 <0.3.0', node: '>=22' },
    peerDependencies: { '@deepseek-ai/dsh-tool-runtime': '^0.2.2', other: '^1.0.0' },
    dsh: {
      manifestVersion: 1,
      bundle: { patch: ['./base.patch.yml', './web.patch.yml'], platforms: ['win32', 'linux'], listedByDefault: false },
      client: { platform: 'web', inject: ['@example/tools'], external: ['@example/service/client'], immediately: true },
    },
    scripts: { prepare: 'EXECUTE_THIS_SECRET', build: 'ALSO_SECRET' },
    main: 'arbitrary/file.js',
  })
  assert.equal(DSH_MANIFEST_INSPECTION_BASIS.release, 'dsh-v0.2.2-rc.5')
  assert.equal(result.classification, 'recognized-declarations')
  assert.equal(result.declaredManifestVersion, 1)
  assert.equal(result.declaredDshRange, '>=0.2.0 <0.3.0')
  assert.deepEqual(result.dshPeerRequirements, [{ name: '@deepseek-ai/dsh-tool-runtime', range: '^0.2.2' }])
  assert.deepEqual(result.bundle.declaredPatchPaths, ['./base.patch.yml', './web.patch.yml'])
  assert.deepEqual(result.bundle.declaredPlatforms, ['win32', 'linux'])
  assert.equal(result.bundle.listedByDefault, false)
  assert.deepEqual(result.client.informationalPackageDependencies, ['@example/tools'])
  assert.deepEqual(result.client.moduleRequests, ['@example/service/client'])
  assert.equal(result.client.nativeUiAdaptationRequired, true)
  assert.equal(result.client.immediately, true)
  assert.deepEqual(result.installLifecycleScripts, ['prepare'])
  assert.equal(JSON.stringify(result).includes('SECRET'), false)
  assert.equal(Object.hasOwn(result, 'main'), false)
  assert.ok(Object.isFrozen(result))
  assert.ok(Object.isFrozen(result.bundle.declaredPatchPaths))
  checkUntrusted(result)
})

test('profile reader accepts local partial identity and preserves declared order only', () => {
  const result = inspect({ private: true, dsh: {
    profile: { bundles: ['@deepseek-ai/dsh-base', '@example/dsh-test'] },
  }, dependencies: { '@example/dsh-test': 'link:/secret/local/file' } })
  assert.equal(result.classification, 'recognized-declarations')
  assert.equal(result.version, null)
  assert.deepEqual(result.profile.declaredBundleOrder, ['@deepseek-ai/dsh-base', '@example/dsh-test'])
  assert.equal(result.bundle, null)
  assert.equal(result.declaredManifestVersion, null)
  assert.equal(JSON.stringify(result).includes('secret'), false)
  checkUntrusted(result)
  const unspecified = inspect({ dsh: { profile: {} } })
  assert.equal(unspecified.profile.declaredBundleOrder, null)
})

test('ordinary npm and undeclared/unsupported DSH metadata do not imply compatibility', () => {
  assert.equal(inspect(base).classification, 'unknown')
  assert.equal(inspect({ ...base, dsh: {} }).classification, 'unknown')
  const singlePatch = inspect({ ...base, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  assert.equal(singlePatch.classification, 'recognized-declarations')
  assert.deepEqual(singlePatch.bundle.declaredPatchPaths, ['./cordis.patch.yml'])
  assert.equal(singlePatch.bundle.declaredPlatforms, null)
  const unsupported = [
    { manifestVersion: 2 },
    { bundle: { patch: './a.yml' }, profile: { bundles: [] } },
    { tools: ['arbitrary'] }, { service: 'credentials' }, { inject: ['tools'] },
    { bundle: { patch: './a.yml', tool: 'unknown' } },
    { client: { platform: 'web', script: 'unknown' } },
  ]
  for (const dsh of unsupported) {
    const result = inspect({ ...base, dsh })
    assert.equal(result.classification, 'unsupported')
    checkUntrusted(result)
  }
})

test('invalid paths, identities, client declarations, and limits fail closed', () => {
  for (const patch of ['../x.yml', './sub/../x.yml', 'C:\\x.yml', '/tmp/x.yml', 'https://example/x.yml',
    '\\\\server\\x.yml', './%2e%2e/x.yml', './x.yml\u202e', [], Array(129).fill('./x.yml')]) {
    const result = inspect({ ...base, dsh: { bundle: { patch } } })
    assert.equal(result.classification, 'invalid', JSON.stringify(patch))
    assert.equal(result.bundle, null)
    checkUntrusted(result)
  }
  for (const value of [
    { ...base, name: '../../bad' }, { ...base, version: '1.02.0' }, { ...base, version: '1.0.0-01' },
    { ...base, engines: { dsh: 'file:///secret' } },
    { ...base, dsh: { client: { platform: 'web', inject: ['../../escape'] } } },
    { ...base, dsh: { client: { platform: 'web', external: ['@scope/pkg/../x'] } } },
    { ...base, dsh: { client: { platform: 'web', immediately: 'true' } } },
    { ...base, dsh: { profile: { bundles: ['https://example/pkg'] } } },
    { ...base, dsh: { bundle: { patch: './a.yml', platforms: [] } } },
  ]) checkUntrusted(assertInvalid(value))
})

function assertInvalid(value) {
  const result = inspect(value)
  assert.equal(result.classification, 'invalid')
  return result
}

test('JSON input, no getter calls, proto keys, depth and total bytes are bounded', () => {
  let touched = false
  const malicious = { get dsh() { touched = true; throw new Error('not evaluated') } }
  assert.equal(inspectDshManifestJson(malicious).reason, 'DSH_MANIFEST_EXPECTED_JSON_TEXT')
  assert.equal(touched, false)
  for (const raw of ['{', '[]', '{"__proto__":{"polluted":true}}', '{"constructor":{"prototype":{"x":1}}}']) {
    const result = inspectDshManifestJson(raw)
    assert.equal(result.classification, 'invalid')
    checkUntrusted(result)
  }
  assert.equal(inspectDshManifestJson(' '.repeat(DSH_MANIFEST_JSON_MAX_BYTES + 1)).reason, 'DSH_MANIFEST_TOO_LARGE')
  assert.equal(inspectDshManifestJson('{"x":' + '['.repeat(40) + '0' + ']'.repeat(40) + '}').reason, 'DSH_MANIFEST_COMPLEXITY_LIMIT')
  assert.equal(inspectDshManifestJson(JSON.stringify({ ...base, x: Array(9000).fill(0) })).reason, 'DSH_MANIFEST_COMPLEXITY_LIMIT')
  assert.equal(inspectDshManifestJson(JSON.stringify(base), { sourceKind: 'untrusted-kind' }).classification, 'invalid')
  assert.equal({}.polluted, undefined)
})

test('third-party compatibility extension remains unsupported but standard bundle/client declarations are projected', () => {
  const result = inspect({
    name: '@example/dsh-im-like', version: '5.16.1', dsh: {
      bundle: { patch: './cordis.patch.yml' },
      client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-connection'] },
      compatibility: { dsh: '0.2.2-rc.5', dshReleases: { '0.2.2-rc.5': 'compatible' }, profiles: ['web'] },
    },
  })
  assert.equal(result.classification, 'unsupported')
  assert.equal(result.reason, 'DSH_MANIFEST_UNKNOWN_DECLARATION')
  assert.equal(result.name, '@example/dsh-im-like')
  assert.equal(result.version, '5.16.1')
  assert.deepEqual(result.bundle.declaredPatchPaths, ['./cordis.patch.yml'])
  assert.equal(result.client.platform, 'web')
  assert.deepEqual(result.client.informationalPackageDependencies, ['@deepseek-ai/dsh-client-connection'])
  assert.equal(result.declaredDshRange, null, 'extension claims are not public engines.dsh declarations')
  assert.equal(Object.hasOwn(result, 'dshReleases'), false)
  assert.equal(Object.hasOwn(result, 'profiles'), false)
  assert.equal(JSON.stringify(result).includes('"compatible"'), false)
  checkUntrusted(result)
})