import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_RENDER_DPI,
  MAX_RENDER_DPI,
  MIN_RENDER_DPI,
  SUPPORTED_OPERATIONS,
  inputByteLimit,
  outputByteLimit,
  parsePageNumber,
  selectedPages,
  textCharacterLimit,
  textItemLimit,
  textPageLimit,
} from '../server/adapters/pdfReaderSupport.js'

function withEnv(overrides, fn) {
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]))
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    return fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('PDF reader limits use defaults, accept positive env overrides, and reject invalid values', () => {
  assert.ok(MIN_RENDER_DPI < DEFAULT_RENDER_DPI && DEFAULT_RENDER_DPI < MAX_RENDER_DPI)
  assert.ok(SUPPORTED_OPERATIONS.has('merge'))
  assert.ok(SUPPORTED_OPERATIONS.has('overlay_text'))
  const defaults = withEnv({
    PDF_TOOL_MAX_INPUT_BYTES: undefined,
    PDF_MAX_INPUT_BYTES: undefined,
    PDF_TOOL_MAX_OUTPUT_BYTES: undefined,
    PDF_MAX_OUTPUT_BYTES: undefined,
    PDF_TEXT_MAX_PAGES: undefined,
    PDF_TEXT_MAX_CHARACTERS: undefined,
    PDF_TEXT_MAX_ITEMS: undefined,
  }, () => ({
    input: inputByteLimit(),
    output: outputByteLimit(),
    pages: textPageLimit(),
    characters: textCharacterLimit(),
    items: textItemLimit(),
  }))
  assert.ok(defaults.output > defaults.input && defaults.input > 0)
  assert.equal(defaults.pages, 200)
  assert.equal(defaults.characters, 1_000_000)
  assert.equal(defaults.items, 50_000)

  const overridden = withEnv({
    PDF_TOOL_MAX_INPUT_BYTES: '1048576',
    PDF_TOOL_MAX_OUTPUT_BYTES: '2097152',
    PDF_TEXT_MAX_PAGES: '12',
    PDF_TEXT_MAX_CHARACTERS: '3000',
    PDF_TEXT_MAX_ITEMS: '40',
  }, () => ({
    input: inputByteLimit(),
    output: outputByteLimit(),
    pages: textPageLimit(),
    characters: textCharacterLimit(),
    items: textItemLimit(),
  }))
  assert.deepEqual(overridden, { input: 1048576, output: 2097152, pages: 12, characters: 3000, items: 40 })

  for (const invalid of ['abc', '0', '-1', '1.5']) {
    assert.throws(
      () => withEnv({ PDF_TOOL_MAX_INPUT_BYTES: invalid }, () => inputByteLimit()),
      (error) => error?.code === 'PDF_LIMIT_CONFIG_INVALID' && error?.statusCode === 500,
      invalid,
    )
  }
})

test('parsePageNumber and selectedPages validate, dedupe, and expand page selections', () => {
  assert.equal(parsePageNumber('2', 5, 'page'), 2)
  assert.throws(() => parsePageNumber(0, 5, 'page'), (error) => error?.code === 'PDF_PAGE_OUT_OF_RANGE')
  assert.throws(() => parsePageNumber('3', 2, 'page'), (error) => error?.code === 'PDF_PAGE_OUT_OF_RANGE')
  assert.throws(() => parsePageNumber(1.5, 5, 'page'), (error) => error?.code === 'PDF_PAGE_OUT_OF_RANGE')

  assert.deepEqual(selectedPages({ pages: [3, 1], ranges: ['2', '4-5'] }, 5), [3, 1, 2, 4, 5])
  assert.deepEqual(selectedPages({ pages: [1, 2], ranges: ['1-2'] }, 5), [1, 2])
  assert.deepEqual(selectedPages({ ranges: [{ start: 2, end: 3 }] }, 5), [2, 3])
  assert.deepEqual(selectedPages({}, 3, { defaultAll: true }), [1, 2, 3])

  assert.throws(() => selectedPages({}, 3), (error) => error?.code === 'PDF_EMPTY_PAGE_SELECTION')
  assert.throws(() => selectedPages({ pages: '1' }, 3), (error) => error?.code === 'PDF_INVALID_PAGES')
  assert.throws(() => selectedPages({ ranges: '1-2' }, 3), (error) => error?.code === 'PDF_INVALID_RANGES')
  assert.throws(() => selectedPages({ ranges: ['5-2'] }, 5), (error) => error?.code === 'PDF_INVALID_RANGE')
  assert.throws(() => selectedPages({ ranges: ['2-9'] }, 5), (error) => error?.code === 'PDF_PAGE_OUT_OF_RANGE')
  assert.throws(() => selectedPages({ ranges: ['bad'] }, 5), (error) => error?.code === 'PDF_INVALID_RANGE')
})
