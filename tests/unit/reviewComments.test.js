import assert from 'node:assert/strict'
import test from 'node:test'
import { translateKey } from '../../src/i18n/translations.js'
import { formatComments, revisionPrompt } from '../../src/pages/ChatSplit/preview/reviewComments.js'

function translator(language) {
  return (key, values = {}) => translateKey(key, language).replace(/\{(\w+)\}/g, (_, name) => values[name])
}

const en = translator('en')
const report = { filePath: 'D:/reports/Annual Report.pdf', filename: 'Annual Report.pdf' }

test('a file revision preserves quoted paths, page, target and multiline instructions', () => {
  const prompt = revisionPrompt({
    ...report, location: '  第2页 ', target: { label: '标题' }, note: '  字太小\n调到 16pt  ',
  }, translator('zh'))
  assert.ok(prompt.includes('@"D:/reports/Annual Report.pdf"'))
  assert.ok(prompt.includes('第2页 · 标题'))
  assert.ok(prompt.includes('字太小\n调到 16pt'))
  assert.match(prompt, /inspect_visual_artifact/)
  assert.doesNotMatch(revisionPrompt({ filename: 'notes.md', note: 'clarify' }, en), /inspect_visual_artifact/)
})

test('adjacent edits share the file reference and final verification, keeping distinct numbered targets', () => {
  const items = [
    { ...report, location: 'Page 1', target: { label: 'heading' }, note: 'Enlarge' },
    { ...report, location: 'Page 2', target: { label: 'caption' }, note: 'Enlarge' },
  ]
  const text = formatComments(items, en)
  assert.equal(text.split('@"D:/reports/Annual Report.pdf"').length - 1, 1)
  assert.equal(text.split('inspect_visual_artifact').length - 1, 1)
  assert.match(text, /1\. [^]*Page 1 · heading[^]*Enlarge[^]*2\. [^]*Page 2 · caption[^]*Enlarge[^]*inspect_visual_artifact/)
  assert.equal(formatComments([items[0]], en), '1. ' + revisionPrompt(items[0], en))
})

test('same-name files in different directories and web targets stay separate and ordered', () => {
  const text = formatComments([
    { ...report, note: 'First' },
    { ...report, filePath: 'D:/other/Annual Report.pdf', note: 'Second' },
    { page: 'https://example.org/docs', target: { label: '#title' }, note: 'Third' },
    { ...report, note: 'Fourth' },
  ], en)
  assert.match(text, /1\. [^]*reports\/Annual Report[^]*First[^]*2\. [^]*other\/Annual Report[^]*Second/)
  assert.ok(text.includes('3. Page comment · https://example.org/docs\nTarget: #title\nRequest: Third'))
  assert.match(text, /Third[^]*4\. [^]*reports\/Annual Report[^]*Fourth/)
})

test('an incomplete batch cannot turn into a partial request or dangling numbers', () => {
  const valid = { ...report, note: 'Make larger' }
  assert.equal(formatComments([], en), '')
  for (const invalid of [{ note: '   ' }, { page: 'https://example.org', note: 'Fix' },
    { page: 'https://example.org', target: { label: ' ' }, note: 'Fix' }]) {
    assert.equal(revisionPrompt(invalid, en), '')
    assert.equal(formatComments([valid, invalid], en), '')
  }
})

test('pathless artifacts share instructions only within the same preview instance', () => {
  const file = { filename: 'deck.pptx', note: 'Center title', viewport: Symbol() }
  const another = { ...file, viewport: Symbol() }
  const text = formatComments([file, { ...file, note: 'Align footer' }, another], en)
  assert.equal(text.split('inspect_visual_artifact').length - 1, 2)
  assert.equal(text.split('deck.pptx').length - 1, 2)
  assert.match(text, /1\. [^]*Center title[^]*2\. [^]*Align footer[^]*3\. [^]*Center title/)
  const unknown = { filename: 'deck.pptx', note: 'Review' }
  assert.equal(formatComments([unknown, unknown], en).split('deck.pptx').length - 1, 2)
})
