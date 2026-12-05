import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const cwd = process.cwd()
execFileSync(process.execPath, ['--test', 'test/storage.test.js'], { cwd, stdio: 'inherit', windowsHide: true })

const mod = await import(pathToFileURL(path.join(cwd, 'src/index.js')).href)
const { openStore } = mod

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wal-verify-'))
const walPath = path.join(dir, 'db.wal')
const store = openStore(walPath)

let m1 = 0
const migs = [
  { id: 'm1', up: (s) => { m1 += 1; s.set('acct:a', 100); s.set('acct:b', 100) } },
]
store.migrate(migs)
store.migrate(migs)
assert.equal(m1, 1)

// Failing multi-step migration rolls back completely on memory + disk
assert.throws(() => store.migrate([
  ...migs,
  { id: 'm2-fail', up: (s) => { s.set('acct:a', 0); s.delete('acct:b'); throw new Error('boom') } },
]), /boom/)
assert.equal(store.get('acct:a'), 100)
assert.equal(store.get('acct:b'), 100)
assert.equal(openStore(walPath).get('acct:b'), 100)

// 30 concurrent transfers conserve total sum = 200
await Promise.all(Array.from({ length: 30 }, (_, i) => store.transaction(async (tx) => {
  const from = i % 2 === 0 ? 'acct:a' : 'acct:b'
  const to = i % 2 === 0 ? 'acct:b' : 'acct:a'
  const a = tx.get(from)
  const b = tx.get(to)
  await new Promise((r) => setTimeout(r, i % 3))
  tx.set(from, a - 1)
  tx.set(to, b + 1)
})))
const reopened = openStore(walPath)
assert.equal(reopened.get('acct:a') + reopened.get('acct:b'), 200)

// Truncated trailing partial WAL line + subsequent valid write survives reopen
fs.appendFileSync(walPath, '{"op":"set","key":"corrupt', 'utf8')
const afterCrash = openStore(walPath)
assert.equal(afterCrash.get('acct:a') + afterCrash.get('acct:b'), 200)
afterCrash.set('postCrash', { ok: true })
assert.deepEqual(openStore(walPath).get('postCrash'), { ok: true })

fs.rmSync(dir, { recursive: true, force: true })
console.log('VERIFIED hard-storage-migration-tx')
