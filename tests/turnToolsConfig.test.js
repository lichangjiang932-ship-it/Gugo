import assert from 'node:assert/strict'
import test from 'node:test'

import {
  applyDirectoryAuthorizationToolsConfig,
  applyServerToolsConfig,
  normalizeNames,
  normalizeServerToolsConfig,
  restoreDirectoryAuthorizationToolSpecs,
} from '../server/services/turnToolsConfig.js'
import { HOST_PROJECT_TESTS_MODE } from '../shared/turnToolAllowlist.js'

const spec = (name) => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })

test('normalizeNames deduplicates, trims, drops blanks, and caps length', () => {
  assert.deepEqual(normalizeNames([' read_file ', '', 'read_file', 'edit_file']), ['read_file', 'edit_file'])
  assert.equal(normalizeNames(Array.from({ length: 20 }, (_, i) => `t${i}`), 5).length, 5)
})

test('normalizeServerToolsConfig fails closed on invalid editExistingPaths and filters disabled/disallowed tools', () => {
  const invalidBoundary = normalizeServerToolsConfig({
    enabled: ['read_file', 'edit_file'],
    allowed: ['read_file', 'edit_file'],
    editExistingPaths: ['../escape.js'],
  })
  assert.deepEqual(invalidBoundary.allowed, [])
  assert.deepEqual(invalidBoundary.enabled, [])

  const valid = normalizeServerToolsConfig({
    enabled: ['read_file', 'edit_file', 'bash_exec'],
    disabled: ['bash_exec'],
    allowed: ['read_file', 'edit_file'],
    editExistingPaths: ['src/b.js', 'src/a.js', 'src/a.js'],
    hostVerificationHandoff: HOST_PROJECT_TESTS_MODE,
  })
  assert.deepEqual(valid.allowed, ['edit_file', 'read_file'])
  assert.deepEqual(valid.enabled, ['read_file', 'edit_file'])
  assert.deepEqual(valid.editExistingPaths, ['src/a.js', 'src/b.js'])
  assert.equal(valid.hostVerificationHandoff, HOST_PROJECT_TESTS_MODE)
})

test('applyDirectoryAuthorizationToolsConfig respects disabled switches, accessMode, and editExistingPaths lock', () => {
  const readOnly = applyDirectoryAuthorizationToolsConfig(
    { enabled: [], disabled: ['read_file'] },
    { type: 'directory_authorization', approved: true, access_mode: 'read_only', path: '/tmp/a', grant_id: 'g1' },
  )
  assert.deepEqual(readOnly.enabled, ['list_directory'])
  assert.deepEqual(readOnly.disabled, ['read_file'])

  const readWrite = applyDirectoryAuthorizationToolsConfig(
    { enabled: [], disabled: ['bash_exec'], allowed: ['read_file', 'edit_file', 'list_directory', 'bash_exec'] },
    { type: 'directory_authorization', approved: true, access_mode: 'read_write', path: '/tmp/a', grant_id: 'g2' },
  )
  assert.deepEqual(readWrite.enabled, ['edit_file', 'list_directory', 'read_file'])

  const locked = applyDirectoryAuthorizationToolsConfig(
    { allowed: ['read_file', 'edit_file'], editExistingPaths: ['src/a.js'] },
    { type: 'directory_authorization', approved: true, access_mode: 'read_write', path: '/tmp/a', grant_id: 'g3' },
  )
  assert.deepEqual(locked.enabled, [])
})

test('restoreDirectoryAuthorizationToolSpecs and applyServerToolsConfig enforce allowlist and disabled gates', () => {
  const restored = restoreDirectoryAuthorizationToolSpecs(
    [spec('read_file')],
    { type: 'directory_authorization', approved: true, access_mode: 'read_write', path: '/tmp/a', grant_id: 'g1' },
    [spec('edit_file'), spec('bash_exec'), spec('web_search')],
  )
  assert.deepEqual(restored.map((s) => s.function.name), ['read_file', 'edit_file', 'bash_exec'])

  const filtered = applyServerToolsConfig(
    [spec('read_file'), spec('edit_file'), spec('bash_exec'), {}],
    { allowed: ['read_file', 'edit_file', 'bash_exec'], disabled: ['bash_exec'] },
  )
  assert.deepEqual(filtered.map((s) => s.function.name), ['read_file', 'edit_file'])
})
