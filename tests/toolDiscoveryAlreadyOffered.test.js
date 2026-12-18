import assert from 'node:assert/strict'
import { test } from 'node:test'

import { activateSearchedTools } from '../server/services/loop/toolDiscovery.js'

function spec(name) {
  return { type: 'function', function: { name } }
}

function runDiscovery(query, activeToolSpecs, eligibleFallbackToolSpecs) {
  const state = {
    activeToolSpecs: [...activeToolSpecs],
    eligibleFallbackToolSpecs,
    authorizedArtifactTools: new Set(),
    dynamicallyMountedToolNames: new Set(),
    availableVerificationToolNames: [],
    iteration: { deferredPostBatchMessages: [] },
  }
  const outcome = { result: { ok: true } }
  activateSearchedTools(state, outcome, { name: 'search_tools', args: { query } })
  return { state, result: outcome.result }
}

test('searching for an already offered capability explicitly directs the model to the exact available name', () => {
  const offered = spec('read_file')
  const other = spec('find_files')
  const { state, result } = runDiscovery('select:read_file', [offered], [offered, other])
  assert.deepEqual(result.matches.map(({ name, activated }) => ({ name, activated })), [
    { name: 'read_file', activated: true },
  ])
  assert.deepEqual(result.activatedToolNames, [])
  assert.match(result.hint, /No new capability was mounted/)
  assert.match(result.hint, /already offered: read_file/)
  assert.match(result.hint, /approval requirements still apply/i)
  assert.deepEqual(state.activeToolSpecs, [offered])
  assert.deepEqual([...state.dynamicallyMountedToolNames], [])
  assert.deepEqual(state.iteration.deferredPostBatchMessages, [])
})

test('an exact search that actually mounts a deferred capability does not claim all were already offered', () => {
  const offered = spec('read_file')
  const authorizedDeferred = spec('find_files')
  const { state, result } = runDiscovery('select:find_files', [offered], [offered, authorizedDeferred])
  assert.deepEqual(result.activatedToolNames, ['find_files'])
  assert.doesNotMatch(result.hint || '', /No new capability was mounted/)
  assert.deepEqual(state.activeToolSpecs, [offered, authorizedDeferred])
})

test('an unmatched exact search does not fabricate an offered capability or claim a match', () => {
  const offered = spec('read_file')
  const { state, result } = runDiscovery('select:does_not_exist', [offered], [offered])
  assert.deepEqual(result.matches, [])
  assert.deepEqual(result.activatedToolNames, [])
  assert.equal(result.hint, undefined)
  assert.deepEqual(state.activeToolSpecs, [offered])
})