import { spawnSync } from 'node:child_process'

// Run through the normal test launcher for temp DB, home and fixture isolation.
const result = spawnSync(process.execPath, ['scripts/run-tests.js', 'tests/longTaskContinuity.test.js'], {
  env: { ...process.env, GUGO_LONG_RUN_STRESS: '1', GUGO_LOAD_DOTENV: '0' },
  stdio: 'inherit', windowsHide: true,
})
process.exitCode = result.status ?? 1
