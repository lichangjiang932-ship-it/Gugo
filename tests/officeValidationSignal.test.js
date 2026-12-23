import '../scripts/testEnvironment.mjs'
import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import JSZip from 'jszip'
import { buildPptxArtifactBuffer } from '../server/services/pptxArtifactFormat.js'
import { buildXlsxArtifactBuffer } from '../server/services/xlsxArtifactFormat.js'
import { validateGeneratedArtifactFile } from '../server/services/generatedArtifactFormatValidation.js'
import { validateGeneratedArtifactOffice } from '../server/services/generatedArtifactOfficeValidation.js'

const workspace = fs.mkdtempSync(path.join(process.env.APP_DATA_DIR, 'office-signal-'))
process.env.WORKSPACE_ROOT = workspace
process.env.WORKSPACE_FS_ENABLED = '1'
process.env.WORKSPACE_SHARED_TRUSTED = '1'
const { getDefaultToolDispatch } = await import('../server/services/toolDispatchCapabilities.js')
const { executeServerTool } = await import('../server/services/toolLoopHeuristics.js')
const { verifyLightModePendingMutations } = await import('../server/services/loop/lightMutationDiskVerifier.js')
const { publishLocalArtifacts } = await import('../server/services/loop/localArtifactPublication.js')
const { publishGeneratedArtifact } = await import('../server/services/artifactPublishing.js')

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWOQz38NQQxwFgBTqAjXImzcIAAAAABJRU5ErkJggg==',
  'base64',
)
const workbook = await buildXlsxArtifactBuffer({
  sheets: [{ name: 'Data', rows: [['A']] }],
  preparedImages: [{ buffer: png, extension: 'png', pixelWidth: 3, pixelHeight: 2, targetIndex: 1, anchor: 'B2' }],
})
const { buffer: presentation } = await buildPptxArtifactBuffer({
  title: 'Chart',
  slides: [{ title: 'Chart', layout: 'chart', chart: {
    type: 'bar', categories: ['A', 'B'], series: [{ name: 'Data', values: [1, 2] }],
  } }],
})

async function fixture(thumbnail) {
  const zip = await JSZip.loadAsync(presentation)
  if (thumbnail) {
    zip.file('docProps/thumbnail.png', png)
    const types = await zip.file('[Content_Types].xml').async('string')
    zip.file('[Content_Types].xml', types.replace('</Types>',
      '<Override PartName="/docProps/thumbnail.png" ContentType="image/png"/></Types>'))
    const rels = await zip.file('_rels/.rels').async('string')
    zip.file('_rels/.rels', rels.replace('</Relationships>',
      '<Relationship Id="thumb" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail" Target="docProps/thumbnail.png"/></Relationships>'))
  } else {
    const name = 'ppt/embeddings/Microsoft_Excel_Worksheet1.xlsx'
    assert.ok(zip.file(name))
    zip.file(name, workbook)
  }
  const filePath = path.join(workspace, thumbnail ? 'thumbnail.pptx' : 'nested.pptx')
  fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }))
  return filePath
}

const nested = await fixture(false)
const thumbnail = await fixture(true)
const cancelled = { name: 'AbortError', code: 'ABORT_ERR', statusCode: 499, cancelled: true }
const timeout = { code: 'PDF_IMAGE_WORKER_TIMEOUT', statusCode: 504 }

// Trigger only once the real image worker has started. An entry-point check alone cannot pass.
function onWorkerStart(t, action) {
  const launches = channel('child_process')
  let worker
  const observe = ({ process: child }) => {
    worker = child
    launches.unsubscribe(observe)
    queueMicrotask(action)
  }
  launches.subscribe(observe)
  t.after(() => launches.unsubscribe(observe))
  return () => assert.equal(worker?.killed, true)
}

test('cancelled Office validation stops before opening the file or parsing a package', async () => {
  const signal = AbortSignal.abort()
  await assert.rejects(validateGeneratedArtifactFile({ filePath: path.join(workspace, 'missing.pptx'), signal }), cancelled)
  await assert.rejects(validateGeneratedArtifactOffice(Buffer.alloc(0), 'xlsx', signal), cancelled)
})

const read = signal => executeServerTool({ name: 'read_file', args: { path: nested }, job: {}, signal })
const verify = signal => verifyLightModePendingMutations({
  loopPolicyMode: 'light', pendingMutationTargets: new Set([nested]), convo: [], signal,
})
const publish = signal => publishLocalArtifacts({
  job: {}, step: {}, localArtifactPublicationAllowed: true, signal, toolDispatch: getDefaultToolDispatch(),
}, { result: { ok: true, path: nested } }, { name: 'write_file' }, true)

for (const [label, run] of [
  ['XLSX drawing', signal => validateGeneratedArtifactOffice(workbook, 'xlsx', signal)],
  ['PPTX thumbnail', signal => validateGeneratedArtifactFile({ filePath: thumbnail, signal })],
  ['PPTX embedded chart workbook', signal => validateGeneratedArtifactFile({ filePath: nested, signal })],
  ['read_file', read], ['disk verification', verify], ['local publication', publish],
  ['generated publication', signal => publishGeneratedArtifact({
    name: 'create_pptx', artifact: { fullPath: thumbnail, filename: 'thumbnail.pptx', type: 'pptx' }, signal,
  })],
]) {
  test(label + ' propagates cancellation during image validation', async t => {
    const controller = new AbortController()
    const assertStopped = onWorkerStart(t, () => controller.abort())
    await assert.rejects(run(controller.signal), cancelled)
    assertStopped()
  })
}

for (const [label, run] of [
  ['PPTX thumbnail', () => validateGeneratedArtifactFile({ filePath: thumbnail })],
  ['read_file', read], ['disk verification', verify], ['local publication', publish],
]) {
  test(label + ' preserves image worker timeout instead of reporting a malformed document', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const assertStopped = onWorkerStart(t, () => t.mock.timers.tick(120_000))
    await assert.rejects(run(), timeout)
    assertStopped()
  })
}

test('the next valid presentation still validates after cancellation and timeout', async () => {
  for (const filePath of [nested, thumbnail]) {
    assert.equal((await validateGeneratedArtifactFile({ filePath })).format, 'pptx')
  }
})
