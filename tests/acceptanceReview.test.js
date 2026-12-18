import assert from 'node:assert/strict'
import test from 'node:test'
import { subjectiveCriteria, validateReview } from '../server/services/loop/acceptanceReview.js'

test('extracts only explicit subjective clauses in user order', () => {
  assert.deepEqual(subjectiveCriteria('验收标准：\n代码易读\n可维护性强\n备注：命名清晰'), ['代码易读', '可维护性强'])
  assert.deepEqual(subjectiveCriteria('修复导出。验收标准：测试通过，代码可读性好；便于维护。'), ['代码可读性好', '便于维护'])
  assert.deepEqual(subjectiveCriteria('## Acceptance criteria\n1. Readable code\n2. Tests pass\n- Easy to maintain\n## Notes\n- Readability'),
    ['Readable code', 'Easy to maintain'])
  assert.deepEqual(subjectiveCriteria('验收要求：\n- 命名清晰\n- 可维护性强\n\n背景：可读性差'), ['命名清晰', '可维护性强'])
})

test('ignores ordinary requests, generic praise and objective checks', () => {
  for (const text of [null, '', '提高可读性和可维护性', '验收标准：质量好，测试通过，文件可读', '讨论验收标准：可读性']) {
    assert.deepEqual(subjectiveCriteria(text), [])
  }
})

const receipts = new Set(['receipt-1'])
const review = { ac_id: 'ac-1', verdict: 'passed', reason: '变量名表达了用途', evidence_id: 'receipt-1' }

test('accepts both supported outcomes with trusted receipts', () => {
  assert.equal(validateReview(review, receipts), true)
  assert.equal(validateReview({ ...review, verdict: 'failed', reason: '变量名含义不明' }, receipts), true)
})

test('rejects malformed reviews, missing reasons and untrusted references', () => {
  for (const patch of [
    { ac_id: ' ' }, { verdict: 'unknown' }, { verdict: 'Passed' }, { reason: '\t' },
    { reason: 1 }, { evidence_id: 'invented' }, { evidence_id: ' receipt-1' },
    { verdict: 'failed', evidence_id: undefined },
  ]) {
    assert.equal(validateReview({ ...review, ...patch }, receipts), false)
  }
  assert.equal(validateReview(null, receipts), false)
  assert.equal(validateReview(review, { has: () => true }), false)
  assert.equal(validateReview({ ...review, evidence_id: '' }, new Set([''])), false)
})
