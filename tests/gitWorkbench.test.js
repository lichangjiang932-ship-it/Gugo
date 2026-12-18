import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import test from 'node:test'

import {
  gitStatusTool,
  gitDiffTool,
  runProjectCheckTool,
  npmCommandArgs,
  gitCommitTool,
  gitPushTool,
  gitRollbackTool,
  gitWriteTool,
  dispatchGitTool,
  handleGitWorkbenchRequest,
  GIT_TOOL_SPECS,
} from '../server/adapters/gitWorkbench.js'
import { createUser, getDb, setUserToolPermission } from '../server/db.js'
import { issueTestSession } from './helpers/testAuth.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function withTempRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-git-'))
  git(cwd, ['init'])
  git(cwd, ['config', 'user.email', 'test@example.com'])
  git(cwd, ['config', 'user.name', 'Test User'])
  fs.writeFileSync(path.join(cwd, 'lint-ok.js'), "console.log('lint-ok')\n", 'utf8')
  fs.writeFileSync(path.join(cwd, 'test-ok.js'), "console.log('test-ok')\n", 'utf8')
  fs.writeFileSync(path.join(cwd, 'build-ok.js'), "console.log('build-ok')\n", 'utf8')
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
    scripts: {
      lint: 'node lint-ok.js',
      test: 'node test-ok.js',
      build: 'node build-ok.js',
    },
  }), 'utf8')
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\n', 'utf8')
  git(cwd, ['add', '.'])
  git(cwd, ['commit', '-m', 'init'])
  return cwd
}

function withEnv(vars, fn) {
  const effectiveVars = { WORKSPACE_SHARED_TRUSTED: '1', ...vars }
  const old = {}
  for (const [key, value] of Object.entries(effectiveVars)) {
    old[key] = process.env[key]
    if (value == null) delete process.env[key]
    else process.env[key] = value
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(old)) {
        if (value == null) delete process.env[key]
        else process.env[key] = value
      }
    })
}

test('packaged Windows project checks launch npm.cmd through the command interpreter', () => {
  assert.deepEqual(npmCommandArgs('build', {
    npmExecPath: '',
    executablePath: 'D:\\Gugo\\Gugo.exe',
    platform: 'win32',
    commandInterpreter: 'C:\\Windows\\System32\\cmd.exe',
    fileExists: () => false,
  }), {
    file: 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', 'npm.cmd', 'run', 'build'],
  })
})

test('git_status requires WORKSPACE_GIT_ENABLED', async () => {
  const cwd = withTempRepo()
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '0' }, async () => {
    await assert.rejects(() => gitStatusTool(), /WORKSPACE_GIT_ENABLED=1/)
  })
})

test('git_status returns only paths relative to the selected subproject, including Unicode names', async () => {
  const repo = withTempRepo()
  const cwd = path.join(repo, '站点')
  fs.mkdirSync(cwd)
  fs.appendFileSync(path.join(repo, 'README.md'), 'outside change\n')
  fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'other project')
  fs.writeFileSync(path.join(cwd, '首页.html'), '<main>hello</main>')
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1' }, async () => {
    const status = await gitStatusTool({ cwd })
    assert.equal(status.root, cwd)
    assert.deepEqual(status.files, [{ status: '??', path: '首页.html' }])
    assert.equal(status.porcelain, '?? 首页.html')
    assert.equal((await gitDiffTool({ cwd })).diff, '')
    assert.deepEqual((await gitStatusTool({ cwd, base: 'HEAD' })).files, [])
  })
})

test('git_status and git_diff report workspace changes', async () => {
  const cwd = withTempRepo()
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nchanged\n', 'utf8')
  fs.writeFileSync(path.join(cwd, 'new.txt'), 'new file\n', 'utf8')
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1' }, async () => {
    const status = await gitStatusTool()
    assert.equal(status.ok, true)
    assert.equal(status.branch, 'master')
    assert.deepEqual(status.files.map((f) => f.path).sort(), ['README.md', 'new.txt'])

    const diff = await gitDiffTool({ path: 'README.md' })
    assert.equal(diff.ok, true)
    assert.match(diff.diff, /changed/)
    assert.doesNotMatch(diff.diff, /new file/)

    git(cwd, ['add', 'README.md'])
    const stagedDiff = await gitDiffTool({ path: 'README.md', staged: true })
    assert.equal(stagedDiff.staged, true)
    assert.match(stagedDiff.diff, /changed/)
    const workingDiff = await gitDiffTool({ path: 'README.md' })
    assert.equal(workingDiff.diff, '')
  })
})

test('run_project_check rejects non-check package scripts', async () => {
  const cwd = withTempRepo()
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '0', WORKSPACE_SHELL_ENABLED: '1' }, async () => {
    const lint = await runProjectCheckTool({ check: 'lint' })
    assert.equal(lint.ok, true)
    assert.equal(lint.passed, true)
    assert.equal(lint.verificationVerdict, 'passed')
    assert.equal(lint.systemFailure, false)
    assert.match(lint.stdout, /lint-ok/)
    const manifestPath = path.join(cwd, 'package.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    manifest.scripts['check:all'] = manifest.scripts.lint
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    const custom = await runProjectCheckTool({ check: 'check:all' })
    assert.equal(custom.ok, true)
    assert.equal(custom.check, 'check:all')
    assert.match(custom.stdout, /lint-ok/)
    await assert.rejects(() => runProjectCheckTool({ check: 'start' }), /requires a test\/lint\/build\/check\/typecheck name/)
  })
})

test('run_project_check reports an unavailable script runner as indeterminate', async () => {
  const cwd = withTempRepo()
  const packageJsonPath = path.join(cwd, 'package.json')
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
  packageJson.scripts.test = 'gugo-verification-runner-that-does-not-exist'
  fs.writeFileSync(packageJsonPath, JSON.stringify(packageJson), 'utf8')
  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '0',
    WORKSPACE_SHELL_ENABLED: '1',
  }, async () => {
    const result = await runProjectCheckTool({ check: 'test' })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'VERIFICATION_TOOLCHAIN_UNAVAILABLE', JSON.stringify(result))
    assert.equal(result.passed, null)
    assert.equal(result.verificationVerdict, 'indeterminate')
    assert.equal(result.failureKind, 'infrastructure')
    assert.equal(result.systemFailure, true)
  })
})

test('run_project_check propagates cancellation as an indeterminate verdict', async () => {
  const cwd = withTempRepo()
  fs.writeFileSync(
    path.join(cwd, 'test-ok.js'),
    'setTimeout(() => console.log("must-not-finish"), 30_000)\n',
    'utf8',
  )
  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '0',
    WORKSPACE_SHELL_ENABLED: '1',
  }, async () => {
    const controller = new AbortController()
    const pending = dispatchGitTool('run_project_check', { check: 'test' }, {
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 100)
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.cancelled, true)
    assert.equal(result.passed, null)
    assert.equal(result.verificationVerdict, 'indeterminate')
    assert.equal(result.failureKind, 'infrastructure')
    assert.equal(result.systemFailure, true)
  })
})

test('run_project_check requires shell authorization instead of the Git gate', async () => {
  const cwd = withTempRepo()
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1', WORKSPACE_SHELL_ENABLED: '0' }, async () => {
    await assert.rejects(
      () => runProjectCheckTool({ check: 'test' }),
      (error) => error?.code === 'WORKSPACE_SHELL_DISABLED',
    )
  })
})

test('run_project_check HTTP audits success, check failure, and permission denial', async () => {
  const cwd = withTempRepo()
  const auditSecret = ['gh', 'p_', 'AuditSecretMustNeverPersist1234567890'].join('')
  const stderrSecret = ['github', '_pat_', 'AuditSecretMustNeverPersist_1234567890'].join('')
  const session = issueTestSession({ email: `project-check-audit-${process.pid}@example.com` })
  const server = http.createServer((req, res) => handleGitWorkbenchRequest(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}/api/tools/check/run`
  const request = (body = { check: 'lint' }) => fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  try {
    await withEnv({
      WORKSPACE_ROOT: cwd,
      WORKSPACE_GIT_ENABLED: '0',
      WORKSPACE_SHELL_ENABLED: '1',
    }, async () => {
      getDb().prepare('DELETE FROM tool_audit WHERE user_id = ? AND tool_name = ?')
        .run(session.userId, 'run_project_check')
      setUserToolPermission({ userId: session.userId, toolName: 'run_project_check', enabled: true })

      const success = await request({ check: 'lint', note: auditSecret })
      assert.equal(success.status, 200)
      assert.equal((await success.json()).ok, true)

      fs.writeFileSync(
        path.join(cwd, 'lint-ok.js'),
        `console.log(${JSON.stringify(auditSecret)})\nconsole.error(${JSON.stringify(stderrSecret)})\nprocess.exitCode = 1\n`,
        'utf8',
      )
      const failed = await request()
      assert.equal(failed.status, 200)
      const failedBody = await failed.json()
      assert.equal(failedBody.ok, false)
      assert.equal(failedBody.passed, false)
      assert.equal(failedBody.verificationVerdict, 'failed')
      assert.equal(failedBody.failureKind, 'project')
      assert.equal(failedBody.systemFailure, false)

      setUserToolPermission({ userId: session.userId, toolName: 'run_project_check', enabled: false })
      const denied = await request()
      assert.equal(denied.status, 403)
      assert.equal((await denied.json()).code, 'TOOL_DISABLED')

      const audit = getDb().prepare(`
        SELECT status, args_json, result_preview FROM tool_audit
        WHERE user_id = ? AND tool_name = ?
        ORDER BY id ASC
      `).all(session.userId, 'run_project_check')
      assert.deepEqual(audit.map(({ status }) => status), ['ok', 'error', 'denied'])
      for (const row of audit) {
        assert.doesNotMatch(`${row.args_json}${row.result_preview}`, new RegExp(auditSecret, 'iu'))
        assert.doesNotMatch(`${row.args_json}${row.result_preview}`, new RegExp(stderrSecret, 'iu'))
        assert.deepEqual(Object.keys(JSON.parse(row.args_json)).sort(), ['check', 'hasCwd'])
      }
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('git_commit requires mutation gate, non-empty message, selected changed files', async () => {
  const cwd = withTempRepo()
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nchanged\n', 'utf8')
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1', WORKSPACE_GIT_MUTATION_ENABLED: '0' }, async () => {
    await assert.rejects(() => gitCommitTool({ message: 'feat: nope', files: ['README.md'] }), /WORKSPACE_GIT_MUTATION_ENABLED=1/)
  })
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1', WORKSPACE_GIT_MUTATION_ENABLED: '1' }, async () => {
    await assert.rejects(() => gitCommitTool({ message: 'x', files: ['README.md'] }), /commit message/)
    await assert.rejects(() => gitCommitTool({ message: 'feat: empty', files: [] }), /selected files/)
    const commit = await gitCommitTool({ message: 'feat: update readme', files: ['README.md'] })
    assert.equal(commit.ok, true)
    assert.match(commit.commit, /^[0-9a-f]{7,40}$/)
    assert.match(git(cwd, ['log', '-1', '--pretty=%s']), /feat: update readme/)
  })
})

test('git_push rejects force push requests', async () => {
  const cwd = withTempRepo()
  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1', WORKSPACE_GIT_MUTATION_ENABLED: '1' }, async () => {
    await assert.rejects(() => gitPushTool({ force: true }), /force push is not allowed/)
  })
})

test('git mutation tools are exposed to autonomous jobs', () => {
  const names = new Set(GIT_TOOL_SPECS.map((spec) => spec.function.name))
  assert.equal(names.has('git_commit'), true)
  assert.equal(names.has('git_push'), true)
  assert.equal(names.has('git_rollback'), true)
  assert.equal(names.has('git_write'), true)
})

test('git_write creates and checks out branches without shell interpolation', async () => {
  const cwd = withTempRepo()
  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '1',
    WORKSPACE_GIT_MUTATION_ENABLED: '1',
  }, async () => {
    const created = await gitWriteTool({ action: 'branch', branch: 'feat/structured-write' })
    assert.equal(created.ok, true)
    assert.equal(created.action, 'create_branch')
    assert.equal(git(cwd, ['branch', '--show-current']).trim(), 'feat/structured-write')

    fs.writeFileSync(path.join(cwd, 'README.md'), 'hello from branch\n', 'utf8')
    git(cwd, ['add', 'README.md'])
    git(cwd, ['commit', '-m', 'test: branch content'])

    const checkedOut = await gitWriteTool({ action: 'checkout', branch: 'master' })
    assert.equal(checkedOut.ok, true)
    assert.deepEqual(checkedOut.changedPaths, ['README.md'])
    assert.equal(git(cwd, ['branch', '--show-current']).trim(), 'master')
  })
})

test('git_write commit uses explicit selected files and checkout rejects dirty worktrees', async () => {
  const cwd = withTempRepo()
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nstructured\n', 'utf8')
  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '1',
    WORKSPACE_GIT_MUTATION_ENABLED: '1',
  }, async () => {
    const committed = await gitWriteTool({
      action: 'commit',
      message: 'feat: structured git write',
      files: ['README.md'],
    })
    assert.equal(committed.ok, true)
    assert.equal(committed.action, 'commit')
    assert.match(committed.commit, /^[0-9a-f]{40}$/u)

    await gitWriteTool({ action: 'branch', branch: 'feat/dirty-target' })
    await gitWriteTool({ action: 'checkout', branch: 'master' })
    fs.writeFileSync(path.join(cwd, 'dirty.txt'), 'dirty\n', 'utf8')
    await assert.rejects(
      () => gitWriteTool({ action: 'checkout', branch: 'feat/dirty-target' }),
      /clean working tree/,
    )
  })
})

test('git_status and git_write preserve Unicode rename paths and commit both sides', async () => {
  const cwd = withTempRepo()
  const originalPath = '旧文档.txt'
  const renamedPath = '新文档.txt'
  fs.writeFileSync(path.join(cwd, originalPath), '中文内容\n', 'utf8')
  git(cwd, ['add', '--', originalPath])
  git(cwd, ['commit', '-m', 'test: add unicode file'])
  git(cwd, ['mv', '--', originalPath, renamedPath])

  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '1',
    WORKSPACE_GIT_MUTATION_ENABLED: '1',
  }, async () => {
    const status = await gitStatusTool()
    assert.deepEqual(status.files, [{
      status: 'R ',
      path: renamedPath,
      originalPath,
    }])

    const committed = await gitWriteTool({
      action: 'commit',
      message: 'test: rename unicode file',
      files: [renamedPath],
    })
    assert.equal(committed.ok, true)
    assert.deepEqual(committed.files, [renamedPath])
    assert.equal(git(cwd, ['status', '--porcelain=v1']), '')
    assert.match(
      git(cwd, ['-c', 'core.quotePath=false', 'show', '--name-status', '--format=', 'HEAD']),
      new RegExp(`R\\d+\\s+${originalPath}\\s+${renamedPath}`),
    )
  })
})

test('git_write commit checks its alias permission without inheriting the legacy git_commit switch', async () => {
  const cwd = withTempRepo()
  const userId = `git-write-permission-${process.pid}`
  createUser({ id: userId, email: `${userId}@example.com` })
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\npermission gate\n', 'utf8')

  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '1',
    WORKSPACE_GIT_MUTATION_ENABLED: '1',
  }, async () => {
    setUserToolPermission({ userId, toolName: 'git_write', enabled: false })
    setUserToolPermission({ userId, toolName: 'git_commit', enabled: true })
    await assert.rejects(
      () => gitWriteTool({
        action: 'commit',
        message: 'test: alias gate',
        files: ['README.md'],
        userId,
      }),
      (error) => error?.code === 'TOOL_DISABLED' && /git_write/u.test(error.message),
    )

    setUserToolPermission({ userId, toolName: 'git_write', enabled: true })
    setUserToolPermission({ userId, toolName: 'git_commit', enabled: false })
    await assert.rejects(
      () => gitCommitTool({
        message: 'test: request injection is ignored',
        files: ['README.md'],
        userId,
        permissionToolName: 'git_write',
      }),
      (error) => error?.code === 'TOOL_DISABLED' && /git_commit/u.test(error.message),
    )

    const committed = await gitWriteTool({
      action: 'commit',
      message: 'test: canonical alias gate',
      files: ['README.md'],
      userId,
    })
    assert.equal(committed.ok, true)
    assert.equal(committed.action, 'commit')
    assert.match(committed.commit, /^[0-9a-f]{40}$/u)
  })
})

test('git_write push checks its alias permission without inheriting the legacy git_push switch', async () => {
  const cwd = withTempRepo()
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-git-remote-'))
  git(remote, ['init', '--bare'])
  git(cwd, ['remote', 'add', 'origin', remote])
  const userId = `git-push-permission-${process.pid}`
  createUser({ id: userId, email: `${userId}@example.com` })

  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '1',
    WORKSPACE_GIT_MUTATION_ENABLED: '1',
  }, async () => {
    setUserToolPermission({ userId, toolName: 'git_write', enabled: true })
    setUserToolPermission({ userId, toolName: 'git_push', enabled: false })
    await assert.rejects(
      () => gitPushTool({
        userId,
        permissionToolName: 'git_write',
      }),
      (error) => error?.code === 'TOOL_DISABLED' && /git_push/u.test(error.message),
    )

    const pushed = await gitWriteTool({ action: 'push', userId })
    assert.equal(pushed.ok, true, JSON.stringify(pushed))
    assert.equal(pushed.action, 'push')
    assert.equal(pushed.branch, 'master')
    assert.equal(git(remote, ['rev-parse', 'refs/heads/master']).trim(), git(cwd, ['rev-parse', 'HEAD']).trim())
  })
})

test('git_rollback reverts only the clean current HEAD without rewriting history', async () => {
  const cwd = withTempRepo()
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nchanged\n', 'utf8')
  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '1',
    WORKSPACE_GIT_MUTATION_ENABLED: '1',
  }, async () => {
    const committed = await gitCommitTool({ message: 'feat: change readme', files: ['README.md'] })
    const rollback = await gitRollbackTool({ commit: committed.commit })
    assert.equal(rollback.ok, true)
    assert.equal(rollback.revertedCommit, committed.commit)
    assert.notEqual(rollback.rollbackCommit, committed.commit)
    assert.deepEqual(rollback.changedPaths, ['README.md'])
    assert.equal(
      fs.readFileSync(path.join(cwd, 'README.md'), 'utf8').replace(/\r\n/g, '\n'),
      'hello\n',
    )
    assert.match(git(cwd, ['log', '-1', '--pretty=%s']), /^Revert /)
  })
})

test('git_rollback refuses dirty worktrees and non-HEAD commits', async () => {
  const cwd = withTempRepo()
  const initial = git(cwd, ['rev-parse', 'HEAD']).trim()
  fs.writeFileSync(path.join(cwd, 'README.md'), 'hello\nchanged\n', 'utf8')
  await withEnv({
    WORKSPACE_ROOT: cwd,
    WORKSPACE_GIT_ENABLED: '1',
    WORKSPACE_GIT_MUTATION_ENABLED: '1',
  }, async () => {
    const committed = await gitCommitTool({ message: 'feat: change readme', files: ['README.md'] })
    await assert.rejects(() => gitRollbackTool({ commit: initial }), /current HEAD/)
    fs.writeFileSync(path.join(cwd, 'dirty.txt'), 'keep me\n', 'utf8')
    await assert.rejects(() => gitRollbackTool({ commit: committed.commit }), /clean working tree/)
    assert.equal(fs.readFileSync(path.join(cwd, 'dirty.txt'), 'utf8'), 'keep me\n')
  })
})

test('git_commit refuses credential filenames the repository never ignored', async () => {
  // No .gitignore on purpose: these are exactly the files git status lists and
  // the tool used to commit, which is the gap this guard closes. An ignored
  // credential never reaches here because status omits it.
  const cwd = withTempRepo()
  const headBefore = git(cwd, ['rev-parse', 'HEAD']).trim()
  fs.writeFileSync(path.join(cwd, '.env'), 'MODEL_API_KEY=sk-live-CANARY\n', 'utf8')
  fs.writeFileSync(path.join(cwd, '.netrc'), 'machine example.com password canary\n', 'utf8')
  fs.writeFileSync(path.join(cwd, 'id_rsa'), '-----BEGIN OPENSSH PRIVATE KEY-----\n', 'utf8')
  fs.writeFileSync(path.join(cwd, 'notes.pem'), 'canary\n', 'utf8')
  fs.writeFileSync(path.join(cwd, 'server.key'), 'canary\n', 'utf8')

  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1', WORKSPACE_GIT_MUTATION_ENABLED: '1' }, async () => {
    for (const file of ['.env', '.netrc', 'id_rsa', 'notes.pem', 'server.key']) {
      await assert.rejects(
        () => gitCommitTool({ message: `feat: add ${file}`, files: [file] }),
        (error) => error?.code === 'GIT_COMMIT_SENSITIVE_FILES' && error.files.includes(file),
        `expected ${file} to be refused`,
      )
    }
    assert.equal(git(cwd, ['rev-parse', 'HEAD']).trim(), headBefore, 'a refused file must not reach HEAD')
    fs.writeFileSync(path.join(cwd, 'app.txt'), 'ordinary change\n', 'utf8')
    // A batch that mixes a credential with an ordinary changed file is refused
    // whole, so the ordinary file is not committed either.
    await assert.rejects(
      () => gitCommitTool({ message: 'feat: mixed batch', files: ['app.txt', '.env'] }),
      (error) => error?.code === 'GIT_COMMIT_SENSITIVE_FILES' && error.files.includes('.env'),
    )
    const ordinary = await gitCommitTool({ message: 'feat: ordinary file', files: ['app.txt'] })
    assert.equal(ordinary.ok, true, 'an ordinary file still commits after a refusal')
  })
})

test('git_commit keeps accepting the documented credential templates', async () => {
  const cwd = withTempRepo()
  fs.writeFileSync(path.join(cwd, '.env.example'), 'MODEL_API_KEY=\n', 'utf8')
  fs.writeFileSync(path.join(cwd, '.env.sample'), 'MODEL_API_KEY=\n', 'utf8')
  fs.writeFileSync(path.join(cwd, 'deploy.pub'), 'ssh-rsa AAAAB3Nza canary\n', 'utf8')

  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1', WORKSPACE_GIT_MUTATION_ENABLED: '1' }, async () => {
    for (const file of ['.env.example', '.env.sample', 'deploy.pub']) {
      const commit = await gitCommitTool({ message: `docs: add ${file}`, files: [file] })
      assert.equal(commit.ok, true, `${file} must stay committable`)
    }
  })
})

test('git_commit still refuses an ignored path, and keeps updating tracked ones', async () => {
  const cwd = withTempRepo()
  fs.writeFileSync(path.join(cwd, 'legacy.cfg'), 'v1\n', 'utf8')
  git(cwd, ['add', 'legacy.cfg'])
  git(cwd, ['commit', '-m', 'feat: legacy config'])
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'secret.txt\nlegacy.cfg\n', 'utf8')
  git(cwd, ['add', '.gitignore'])
  git(cwd, ['commit', '-m', 'chore: ignore rules'])
  fs.writeFileSync(path.join(cwd, 'secret.txt'), 'canary\n', 'utf8')
  fs.writeFileSync(path.join(cwd, 'legacy.cfg'), 'v2\n', 'utf8')

  await withEnv({ WORKSPACE_ROOT: cwd, WORKSPACE_GIT_ENABLED: '1', WORKSPACE_GIT_MUTATION_ENABLED: '1' }, async () => {
    // An ignored path is not in status, so it is refused before this guard runs.
    await assert.rejects(
      () => gitCommitTool({ message: 'feat: add secret', files: ['secret.txt'] }),
      /selected file is not changed/,
    )
    // A rule added after a file was tracked must not freeze it out of commits.
    const tracked = await gitCommitTool({ message: 'feat: bump legacy config', files: ['legacy.cfg'] })
    assert.equal(tracked.ok, true)
  })
})
