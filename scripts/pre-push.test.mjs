import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { load } from 'js-yaml'
import { readPushedFiles, selectAffectedTests } from './select-affected-tests.mjs'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const shell = process.platform === 'win32' ? resolve(git('--exec-path'), '../../../bin/sh.exe') : '/bin/sh'
const head = git('rev-parse', 'HEAD')
const zero = '0'.repeat(head.length)
const update = (ref, oid = head, base = zero) => ['HEAD', oid, 'refs/' + ref, base].join(' ') + '\n'

// Execute the actual hook, substituting only npm so failures are deterministic.
function push(input, fail = '', expectedBases = '') {
  const result = spawnSync(shell, ['-c', `
    npm() {
      if printenv GIT_INDEX_FILE >/dev/null; then exit 9; fi
      if [ -n "$EXPECTED_BASES" ] && [ "$GUGO_PUSH_BASES" != "$EXPECTED_BASES" ]; then exit 8; fi
      echo "$2"
      [ "$2" != "$FAIL_GATE" ]
    }
    . ./.githooks/pre-push
  `], {
    input, encoding: 'utf8',
    env: { ...process.env, GIT_INDEX_FILE: 'fixture-index', FAIL_GATE: fail, EXPECTED_BASES: expectedBases },
  })
  assert.ifError(result.error)
  return { status: result.status, gates: result.stdout.trim().split(/\s+/u).filter(Boolean), error: result.stderr }
}

test('empty and deletion-only pushes skip gates, normal updates check once', () => {
  for (const input of ['', update('heads/main', zero)]) {
    assert.deepEqual(push(input), { status: 0, gates: [], error: '' })
  }
  const ordinary = update('heads/feature') + update('heads/main', zero) + update('heads/other')
  assert.deepEqual(push(ordinary), { status: 0, gates: ['prepush'], error: '' })
})

test('main and release branches pass all non-deletion bases without requiring a freeze', () => {
  const updates = update('heads/main', head, head) + update('heads/release/next') + update('tags/v1.0.0', zero)
  const result = push(updates, 'verify:receipt:current', ' ' + head + ' ' + zero)
  assert.deepEqual(result, { status: 0, gates: ['prepush'], error: '' })
})

test('a release tag requires the current receipt even in a mixed push', () => {
  const result = push(update('heads/topic') + update('tags/v1.2.3') + update('heads/main'))
  assert.equal(result.status, 0, result.error)
  assert.deepEqual(result.gates, ['prepush', 'verify:receipt:current'])
})

test('push selection unions committed ranges independently of staged files', () => {
  const root = process.cwd()
  const emptyTree = execFileSync('git', ['hash-object', '-t', 'tree', '--stdin'], { input: '', encoding: 'utf8' }).trim()
  assert.deepEqual(readPushedFiles(root, [head]), [])
  const files = readPushedFiles(root, [head, emptyTree, emptyTree])
  assert.equal(files.length, new Set(files).size)
  assert.ok(files.includes('tests/verificationReceiptContract.test.js'))
  assert.ok(selectAffectedTests(files, { maxTests: Infinity }).includes('tests/verificationReceiptContract.test.js'))
  assert.throws(() => readPushedFiles(root, ['--cached']), /Invalid pre-push base/)
})

test('bad input, unverified commits and failing gates block the push', () => {
  const release = update('tags/v1.2.3')
  for (const invalid of ['broken\n', update('heads/main', git('rev-parse', 'HEAD^{tree}'))]) {
    const result = push(invalid)
    assert.equal(result.status, 1)
    assert.deepEqual(result.gates, [])
  }
  const failed = push(release, 'prepush')
  assert.equal(failed.status, 1)
  assert.deepEqual(failed.gates, ['prepush'])
  const stale = push(release, 'verify:receipt:current')
  assert.equal(stale.status, 1)
  assert.match(stale.error, /npm run verify:receipt/)
})

test('release depends on a fresh strict bundle from the pinned reusable CI checkout', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(scripts['verify:receipt:current'], 'node scripts/verify-frozen-release.mjs --check-current')
  assert.deepEqual(scripts.prepush.split(' && '), [
    'npm run lint', 'npm run audit:functions -- --check', 'npm run i18n:check', 'npm run deps:check',
    'npm run typecheck', 'node scripts/select-affected-tests.mjs --run --push',
  ])
  const release = load(readFileSync('.github/workflows/release.yml', 'utf8')).jobs
  assert.ok(release.release.needs.includes('ci'))
  assert.equal(release.ci.with.checkout_ref, '${{ needs.target.outputs.commit }}')
  const job = load(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs['release-receipt']
  assert.equal(job.if, "${{ inputs.checkout_ref != '' }}")
  assert.equal(job.env.RELEASE_COMMIT, '${{ inputs.checkout_ref }}')
  assert.equal(job.steps[0].with.ref, '${{ inputs.checkout_ref || github.sha }}')
  assert.ok(!job['continue-on-error'] && job.steps.every(step => !step['continue-on-error'] && !step.if))
  const commands = job.steps.map(step => step.run).join('\n')
  assert.match(commands, /npm run verify:receipt -- --out-dir "\$RECEIPT_DIR"[\s\S]+--verify "\$RECEIPT_DIR" --strict-head/u)
  assert.match(job.steps.at(-1).uses, /^actions\/upload-artifact@[a-f0-9]{40}$/u)
  assert.equal(job.steps.at(-1).with['if-no-files-found'], 'error')
})
