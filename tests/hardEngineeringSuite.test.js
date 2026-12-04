import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { datasetFingerprint, loadLiveEvalDataset } from '../scripts/run-live-agent-evals.mjs'

const DATASET_PATH = path.resolve('evals/hard-engineering-suite.json')

test('hard-engineering-suite loads cleanly, fingerprints setupScript + verifiers, and every unfixed fixture fails its verifier', async (t) => {
  const dataset = await loadLiveEvalDataset(DATASET_PATH)
  assert.equal(dataset.tasks.length, 4)
  const fp = await datasetFingerprint(dataset)
  assert.match(fp, /^[a-f0-9]{64}$/u)

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-hard-suite-sanity-'))
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

  for (const task of dataset.tasks) {
    const workDir = path.join(tempRoot, task.id)
    fs.cpSync(task.source, workDir, { recursive: true })
    if (task.setupScript) {
      const setup = spawnSync(process.execPath, [task.setupScript], {
        cwd: workDir,
        encoding: 'utf8',
        windowsHide: true,
      })
      assert.equal(setup.status, 0, `${task.id} setupScript failed: ${setup.stderr}`)
      const commitCount = Number(
        execFileSync('git', ['rev-list', '--count', 'HEAD'], {
          cwd: workDir,
          encoding: 'utf8',
          windowsHide: true,
        }).trim(),
      )
      assert.equal(commitCount, 6, `${task.id} should initialize 6 realistic git commits`)
    }
    assert.ok(task.verifiers.length >= 1)
    const verifier = task.verifiers[0]
    const outcome = spawnSync(verifier.command, verifier.args, {
      cwd: workDir,
      encoding: 'utf8',
      windowsHide: true,
    })
    assert.notEqual(
      outcome.status,
      0,
      `unfixed fixture ${task.id} must fail its verifier before the agent solves it`,
    )
  }
})
