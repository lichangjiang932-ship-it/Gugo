import assert from 'node:assert/strict'
import fs from 'node:fs'

const readme = fs.readFileSync('README.md', 'utf8')
const normalized = readme.replace(/[`"'*_]/gu, '').replace(/\s+/gu, ' ')

assert.doesNotMatch(
  normalized,
  /currently treats every non-failed status as completed/iu,
  'README.md must remove the stale buggy behavior description',
)
assert.match(
  normalized,
  /(?:\bunknown\b[^\n.]{0,60}?(?:remains?|stays?|preserved?|kept|returns?|produces?|maps?\s+to|resolves?\s+to|evaluates?\s+to|results?\s+in|->|→)[^\n.]{0,40}?\bunknown\b|\bpreserves?\b[^\n.]{0,60}?\bunknown\b)/iu,
  'README.md must document that unknown inputs remain unknown',
)
