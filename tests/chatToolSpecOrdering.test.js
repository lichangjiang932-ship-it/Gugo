import assert from 'node:assert/strict'
import test from 'node:test'

import { stableUniqueSpecs, toolName } from '../server/services/chatToolSpecOrdering.js'

test('toolName extracts trimmed function names safely', () => {
  assert.equal(toolName({ function: { name: '  read_file ' } }), 'read_file')
  assert.equal(toolName({}), '')
  assert.equal(toolName(null), '')
})

test('stableUniqueSpecs produces deterministic order and duplicate resolution independent of registration order', () => {
  const a1 = { type: 'function', function: { name: 'edit_file', description: 'b', parameters: { z: 1, a: 2 } } }
  const a2 = { type: 'function', function: { name: 'edit_file', description: 'a', parameters: { a: 2, z: 1 } } }
  const b = { type: 'function', function: { name: 'bash_exec', description: 'run' } }
  const invalid = { type: 'function', function: { name: '   ' } }

  const forward = stableUniqueSpecs([a1, invalid, b, a2])
  const reversed = stableUniqueSpecs([a2, b, invalid, a1])

  assert.deepEqual(forward.map(toolName), ['bash_exec', 'edit_file'])
  assert.deepEqual(reversed.map(toolName), ['bash_exec', 'edit_file'])
  // Lexicographically smaller canonical description ('a' < 'b') wins regardless of input order.
  assert.equal(forward[1].function.description, 'a')
  assert.equal(reversed[1].function.description, 'a')
})
