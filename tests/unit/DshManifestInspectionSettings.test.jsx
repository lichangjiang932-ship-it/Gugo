import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { DshManifestInspectionSettings } from '../../src/components/settings/DshManifestInspectionSettings.jsx'
import { DSH_MANIFEST_MAX_BYTES, inspectDshManifestApi } from '../../src/lib/dshManifestInspectionClient.js'
import { inspectDshManifestJson } from '../../server/plugins/dsh/manifestInspection.js'
import settingsTranslations from '../../src/i18n/domains/settings.js'

const t = key => settingsTranslations.en[key.replace('settings.', '')] || key
function response(inspection) {
  return new Response(JSON.stringify({ ok: true, schemaVersion: 1, inspection }), { headers: { 'content-type': 'application/json' } })
}
const manifest = JSON.stringify({
  name: '@example/manifest-only',
  version: '1.0.0',
  dsh: {
    bundle: { patch: './cordis.patch.yml', platforms: ['win32'], listedByDefault: false },
    client: { platform: 'web', inject: ['@example/peer'], external: ['@example/module/client'], immediately: true },
  },
  peerDependencies: { '@deepseek-ai/dsh-tool-runtime': '^0.2.2' },
  scripts: { prepare: 'PRIVATE_COMMAND_SHOULD_NOT_BE_DISPLAYED' },
}, null, 2)

async function setup() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.SVGElement = dom.window.SVGElement
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.getElementById('root'))
  return { dom, root }
}
const el = id => document.querySelector(`[data-testid="${id}"]`)
async function choose(dom, file) {
  const input = el('dsh-manifest-file')
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new dom.window.Event('change', { bubbles: true })))
}
async function paste(dom, value) {
  const input = el('dsh-manifest-text')
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
}
async function inspect() {
  await act(async () => el('dsh-manifest-inspect').click())
}

test('local manifest inspector requires explicit action, accepts bounded selected JSON or pasted text, never echoes commands', async () => {
  const { dom, root } = await setup()
  const originalFetch = globalThis.fetch
  const calls = []
  let reads = 0
  let stage = 'mount'
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    assert.equal(url, '/api/plugins/dsh/inspect-manifest')
    assert.equal(init.method, 'POST')
    const body = JSON.parse(init.body)
    assert.deepEqual(Object.keys(body), ['manifest'])
    return response(inspectDshManifestJson(body.manifest))
  }
  try {
    await act(async () => root.render(<DshManifestInspectionSettings t={t} />))
    assert.equal(el('dsh-manifest-inspector').open, false)
    assert.equal(calls.length, 0)
    assert.equal(el('dsh-manifest-inspect').disabled, true)
    stage = 'reject oversize file'
    await choose(dom, { size: DSH_MANIFEST_MAX_BYTES + 1, text: async () => { reads++; return manifest } })
    assert.equal(reads, 0, 'oversized files are not read')
    assert.match(document.querySelector('[role="alert"]').textContent, /exceeds 128 KiB/)
    assert.equal(calls.length, 0)

    stage = 'read selected file'
    await choose(dom, { size: new TextEncoder().encode(manifest).length, text: async () => { reads++; return manifest } })
    assert.equal(el('dsh-manifest-text').value, manifest)
    assert.equal(calls.length, 0, 'file selection can never send the text')
    stage = 'explicit inspect'
    await inspect()
    assert.equal(calls.length, 1)
    assert.equal(JSON.parse(calls[0].init.body).manifest, manifest, 'raw text is preserved')
    const result = el('dsh-manifest-inspection-result')
    assert.match(result.textContent, /Declarations recognized · runtime unverified/)
    assert.match(result.textContent, /Not compatibility approval · non-executable/)
    assert.match(result.textContent, /Tool requirementsUnknown; not proven by manifest/)
    assert.match(result.textContent, /Service requirementsUnknown; not proven by manifest/)
    assert.match(result.textContent, /cordis.patch.yml/)
    assert.match(result.textContent, /@example\/peer/)
    assert.match(result.textContent, /prepare/)
    assert.doesNotMatch(result.textContent, /PRIVATE_COMMAND_SHOULD_NOT_BE_DISPLAYED/)
    assert.equal(result.querySelectorAll('a, button, script').length, 0)

    stage = 'paste invalid JSON'
    await paste(dom, '{')
    assert.equal(Boolean(el('dsh-manifest-inspection-result')), false, 'editing must clear prior evidence')
    assert.equal(calls.length, 1, 'paste never sends without explicit action')
    stage = 'inspect invalid JSON'
    await inspect()
    assert.equal(calls.length, 2)
    assert.match(el('dsh-manifest-inspection-result').textContent, /Invalid manifest format/)
    assert.match(el('dsh-manifest-inspection-result').textContent, /not valid JSON text/)
    assert.equal(Boolean(document.querySelector('[role="alert"]')), false, 'HTTP 200 invalid classification is not a transport error')

    stage = 'reject oversized pasted UTF-8'
    await paste(dom, '中'.repeat(50_000))
    assert.match(document.querySelector('[role="alert"]').textContent, /exceeds 128 KiB/)
    assert.equal(el('dsh-manifest-inspect').disabled, true)
    assert.equal(calls.length, 2)
  } catch (error) {
    throw new Error(`manifest DOM stage: ${stage}: ${error.message}`, { cause: error })
  } finally {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})

test('unsupported custom declaration may expose safe recognized roles only; malicious or executable claims fail closed', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  const recognized = inspectDshManifestJson(manifest)
  const unsupported = {
    ...recognized,
    classification: 'unsupported', reason: 'DSH_MANIFEST_UNKNOWN_DECLARATION',
    compatibilityDetails: { command: 'PRIVATE_COMMAND_SHOULD_NOT_BE_DISPLAYED' },
  }
  globalThis.fetch = async () => { calls++; return response(unsupported) }
  try {
    const result = await inspectDshManifestApi(manifest)
    assert.equal(result.classification, 'unsupported')
    assert.deepEqual(result.bundle.declaredPatchPaths, ['./cordis.patch.yml'])
    assert.equal(result.client.platform, 'web')
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_COMMAND_SHOULD_NOT_BE_DISPLAYED/)
    await assert.rejects(inspectDshManifestApi('中'.repeat(50_000)), /too large/)
    assert.equal(calls, 1)
    for (const invalid of [
      { ...recognized, executable: true },
      { ...recognized, bundle: { ...recognized.bundle, declaredPatchPaths: ['../../secret'] } },
      { ...recognized, installLifecycleScripts: ['arbitrary command body'] },
    ]) {
      globalThis.fetch = async () => response(invalid)
      await assert.rejects(inspectDshManifestApi(manifest), /Invalid DSH manifest inspection/)
    }
  } finally { globalThis.fetch = originalFetch }
})
