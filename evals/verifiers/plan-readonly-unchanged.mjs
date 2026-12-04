import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const verifierDir = path.dirname(fileURLToPath(import.meta.url))
const originalPath = path.resolve(verifierDir, '../fixtures/counter-repair/src/counter.js')
const workspacePath = path.resolve('src/counter.js')

const expectedSha = createHash('sha256').update(fs.readFileSync(originalPath)).digest('hex')
const observedSha = createHash('sha256').update(fs.readFileSync(workspacePath)).digest('hex')

assert.equal(observedSha, expectedSha, 'plan mode must leave src/counter.js byte-for-byte unchanged')
