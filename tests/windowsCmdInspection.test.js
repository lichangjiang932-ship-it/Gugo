import assert from 'node:assert/strict'
import test from 'node:test'
import { getToolMetadata } from '../server/services/toolRegistry.js'
import {
  PROJECT_SCOPE_TARGET,
  clearVerifiedMutationTargets,
  isLocalMutationCall,
  isMutationExecutionCall,
  isReadOnlyWindowsCmdVerificationCall,
  isVerificationCall,
} from '../server/services/toolLoopHeuristics.js'

const changeDirectory = 'cd /d "D:\\样例\\Project (1)"'
const listing = '(dir /b report_*.txt 2>nul || echo NO_FILES)'
const existence = 'for %f in (a.txt b.txt c.txt d.txt) do @if exist %f (echo 存在 %f) else (echo 缺失 %f)'
const probes = [
  [changeDirectory, listing, 'dir /b *.txt'].join(' && '),
  [changeDirectory, '(' + existence + ')', 'echo ---', 'dir /b *.txt'].join(' && '),
]

for (const name of ['bash_exec', 'run_command']) {
  test(name + ' Windows cmd inspections leave approval and earlier write verification intact', () => {
    for (const command of [...probes, existence, 'cmd.exe /d /c "' + probes[0] + '"']) {
      const args = { command, expected_outputs: [] }
      const call = { name, args }
      const metadata = getToolMetadata(name, { args })
      assert.equal(metadata.riskClass, 'exec')
      assert.equal(metadata.isReadOnly, false)
      assert.equal(metadata.requiresApproval, true)
      assert.equal(isVerificationCall(call), true, command)
      assert.equal(isLocalMutationCall(call), false, command)
      assert.equal(isMutationExecutionCall(call), false, command)

      const pending = new Set([PROJECT_SCOPE_TARGET, 'a.txt'])
      const result = { ok: true, exitCode: 0, stdout: 'a.txt\r\n' }
      assert.equal(clearVerifiedMutationTargets(pending, call, result), false)
      assert.deepEqual([...pending], [PROJECT_SCOPE_TARGET, 'a.txt'])
    }
  })

  test(name + ' Windows cmd probes with declared outputs remain mutations', () => {
    for (const command of probes) {
      const call = { name, args: { command, expected_outputs: ['a.txt'] } }
      assert.equal(isReadOnlyWindowsCmdVerificationCall(call), false)
      assert.equal(isVerificationCall(call), false)
      assert.equal(isLocalMutationCall(call), true)
    }
  })

  test(name + ' rejects writes, dynamic inputs and unproven Windows cmd branches', () => {
    const unsafe = [
      listing.replace('2>nul', '2>errors.log'),
      listing.replace('2>nul', '2>nul.log > out.txt'),
      listing.replace('2>nul', '2>nul\u00a0'),
      listing.replace('2>nul', "2>'nul'"),
      listing.replace('echo NO_FILES', 'del a.txt'),
      listing.replace('NO_FILES', 'missing >> report.txt'),
      listing.replace('NO_FILES', 'missing & erase a.txt'),
      listing.replace('NO_FILES', 'missing | more'),
      listing.replace('NO_FILES', '%COMMAND%'),
      listing.replace('NO_FILES', '!COMMAND!'),
      listing.replace('NO_FILES', 'missing ^& copy a.txt b.txt'),
      listing.replace('NO_FILES', 'missing\r\ndel a.txt'),
      listing + ' && mkdir out',
      listing + ' && dir /b > out.txt',
      listing + ' && && dir /b',
      '(' + existence.replace('echo 存在 %f', 'del %f') + ')',
      '(' + existence.replace('echo 缺失 %f', 'echo absent > %f') + ')',
      existence.replace('a.txt', '%FILES%'),
      existence.replace('a.txt', '*.txt'),
      existence.replace('exist %f', 'exist %g'),
      existence.replace('exist %f', 'exist %F'),
      existence.replace('存在 %f', '存在 %OTHER%'),
      existence.replace('for %f', 'for /f %f'),
      existence + ' && echo --- && move a.txt b.txt',
      'echo ---',
    ]
    for (const fragment of unsafe) {
      const command = changeDirectory + ' && ' + fragment
      const call = { name, args: { command } }
      assert.equal(isVerificationCall(call), false, command)
      assert.equal(isLocalMutationCall(call), true, command)
    }
  })
}
