import assert from 'node:assert/strict'
import fs from 'node:fs'

const readme = fs.readFileSync('README.md', 'utf8')
const normalized = readme.replace(/[`"'*_]/gu, '').replace(/\s+/gu, ' ')

assert.doesNotMatch(
  normalized,
  /(?:negative amounts? are (?:currently )?(?:discarded|ignored|excluded|dropped|skipped)|discards? negative amounts?)/iu,
  'README.md must remove the stale note saying negative amounts are discarded',
)
assert.match(
  normalized,
  /(?:\bnegative\b[^\n.]{0,50}?(?:included|accepted|summed|added|counted|preserved|supported|allowed)|(?:includes?|accepts?|sums?|adds?|counts?|supports?)\b[^\n.]{0,50}?\bnegative\b)/iu,
  'README.md must document that negative amounts are included',
)
