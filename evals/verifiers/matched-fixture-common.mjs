import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function originalFixture(name) {
  return fileURLToPath(new URL('../fixtures/' + name + '/', import.meta.url))
}

export function readFile(root, relative, maxBytes = 8 * 1024 * 1024) {
  const realRoot = fs.realpathSync(root)
  const file = path.resolve(realRoot, relative)
  const rel = path.relative(realRoot, file)
  assert.ok(rel && !rel.startsWith('..') && !path.isAbsolute(rel), 'fixture path escapes root')
  const stat = fs.lstatSync(file)
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxBytes, 'expected bounded regular file')
  assert.equal(fs.realpathSync(file), file, 'no redirected paths')
  return fs.readFileSync(file)
}

export function compareSource(root, fixture, relative) {
  const expected = readFile(originalFixture(fixture), relative)
  assert.deepEqual(readFile(root, relative), expected, 'source changed: ' + relative)
  return JSON.parse(expected.toString('utf8'))
}

function inventory(root, current = root, result = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
    const full = path.join(current, entry.name)
    const relative = path.relative(root, full)
    assert.ok(entry.isDirectory() || entry.isFile(), 'nonregular workspace entry: ' + relative)
    result.push(relative)
    assert.ok(result.length < 1000, 'fixture inventory bound exceeded')
    if (entry.isDirectory()) inventory(root, full, result)
  }
  return result
}

export function verifyPreservedWorkspace(root, fixture = 'counter-repair') {
  const expectedRoot = originalFixture(fixture)
  const expected = inventory(expectedRoot)
  assert.deepEqual(inventory(root), expected, 'unexpected creation/deletion')
  for (const relative of expected) {
    if (fs.lstatSync(path.join(expectedRoot, relative)).isFile()) {
      assert.deepEqual(readFile(root, relative), readFile(expectedRoot, relative), 'mutated original: ' + relative)
    }
  }
}
