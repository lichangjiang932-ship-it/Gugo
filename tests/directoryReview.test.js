import assert from 'node:assert/strict'
import test from 'node:test'

import { pickRepresentativeFiles } from '../server/services/loop/heuristics/directoryReview.js'

test('pickRepresentativeFiles skips lockfiles and log files in favor of real project config/entry files', () => {
  const entries = [
    { name: '.gitignore', type: 'file' },
    { name: '.storybook-build.log', type: 'file' },
    { name: 'debug.log', type: 'file' },
    { name: 'package-lock.json', type: 'file' },
    { name: 'yarn.lock', type: 'file' },
    { name: 'pnpm-lock.yaml', type: 'file' },
    { name: 'Cargo.lock', type: 'file' },
    { name: 'go.sum', type: 'file' },
    { name: 'package.json', type: 'file' },
    { name: 'README.md', type: 'file' },
    { name: 'tsconfig.base.json', type: 'file' },
  ]
  assert.deepEqual(pickRepresentativeFiles(entries), ['README.md', 'package.json', 'tsconfig.base.json'])
})
