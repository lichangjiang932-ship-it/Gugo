import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import JSZip from 'jszip'

import { validateGeneratedArtifactOffice } from '../server/services/generatedArtifactOfficeValidation.js'
import { buildXlsxArtifactBuffer } from '../server/services/xlsxArtifactFormat.js'

const workbook = await buildXlsxArtifactBuffer({ sheets: [{ name: 'Data', rows: [['A & B']] }] })

async function replacePart(name, source) {
  const zip = await JSZip.loadAsync(workbook)
  zip.file(name, source)
  return zip.generateAsync({ type: 'nodebuffer' })
}

function observeWindows(t, failure) {
  const getWindow = Object.getOwnPropertyDescriptor(JSDOM.prototype, 'window').get
  const closes = new Map()
  t.mock.getter(JSDOM.prototype, 'window', function () {
    const window = getWindow.call(this)
    if (!closes.has(window)) {
      closes.set(window, t.mock.method(window, 'close'))
      if (failure) t.mock.method(window.DOMParser.prototype, 'parseFromString', () => { throw failure })
    }
    return window
  })
  return () => [...closes.values()].map(close => close.mock.callCount())
}

test('Office rejects empty XML and forbidden doctypes before opening a parser window', async t => {
  const closeCounts = observeWindows(t)
  for (const source of ['', '<!DOCTYPE Types><Types/>']) {
    const bytes = await replacePart('[Content_Types].xml', source)
    await assert.rejects(validateGeneratedArtifactOffice(bytes, 'xlsx'), { code: 'ARTIFACT_FORMAT_XML_INVALID' })
  }
  assert.deepEqual(closeCounts(), [])
})

test('Office closes one window per package on malformed XML and subsequent successful validations', async t => {
  const closeCounts = observeWindows(t)
  const bytes = await replacePart('xl/workbook.xml', '<workbook>')
  await assert.rejects(validateGeneratedArtifactOffice(bytes, 'xlsx'), {
    code: 'ARTIFACT_FORMAT_XML_INVALID', message: /xl\/workbook\.xml is not well formed/,
  })
  assert.deepEqual(closeCounts(), [1])
  await Promise.all([validateGeneratedArtifactOffice(workbook, 'xlsx'), validateGeneratedArtifactOffice(workbook, 'xlsx')])
  assert.deepEqual(closeCounts(), [1, 1, 1])
})

test('Office closes the window and preserves the cause when XML parsing throws', async t => {
  const failure = new Error('parse failed')
  const closeCounts = observeWindows(t, failure)
  await assert.rejects(validateGeneratedArtifactOffice(workbook, 'xlsx'), {
    code: 'ARTIFACT_FORMAT_XML_INVALID', cause: failure,
  })
  assert.deepEqual(closeCounts(), [1])
})
