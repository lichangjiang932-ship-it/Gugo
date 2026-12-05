import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shellTrustWarning, warnShellTrust } from '../server/utils/bashGuard.js'

test('shellTrustWarning returns a message when WORKSPACE_SHELL_ENABLED=1', () => {
  const msg = shellTrustWarning({ WORKSPACE_SHELL_ENABLED: '1' })
  assert.ok(msg, 'should return a non-empty warning when shell enabled')
  assert.match(msg, /信任|trust/i)
})

test('shellTrustWarning distinguishes default OS containment, explicit host execution, and Docker isolation', () => {
  const defaultAuto = shellTrustWarning({ WORKSPACE_SHELL_ENABLED: '1' })
  const host = shellTrustWarning({
    WORKSPACE_SHELL_ENABLED: '1',
    SHELL_SANDBOX_MODE: 'host',
  })
  const docker = shellTrustWarning({
    WORKSPACE_SHELL_ENABLED: '1',
    SHELL_SANDBOX_MODE: 'docker',
  })
  assert.match(defaultAuto, /OS 内核约束模式/iu)
  assert.match(defaultAuto, /SHELL_REQUIRE_OS_ISOLATION/)
  assert.match(host, /host.*完全信任/iu)
  assert.match(host, /SHELL_REQUIRE_OS_ISOLATION/)
  assert.match(docker, /Docker.*禁网/iu)
  assert.doesNotMatch(docker, /完全信任/)
})

test('shellTrustWarning reports refused host Shell in multi-user mode instead of claiming host execution', () => {
  const refused = shellTrustWarning({ WORKSPACE_SHELL_ENABLED: '1', AUTH_MODE: 'multi-user' })
  assert.match(refused, /SHELL_HOST_MULTI_USER_DISABLED/)
  assert.match(refused, /SHELL_ALLOW_HOST_IN_MULTI_USER=1/)
  assert.doesNotMatch(refused, /已开启 host 模式/)
  const optedInAuto = shellTrustWarning({
    WORKSPACE_SHELL_ENABLED: '1', AUTH_MODE: 'multi_user', SHELL_ALLOW_HOST_IN_MULTI_USER: '1',
  })
  assert.match(optedInAuto, /OS 内核约束模式/iu)
  const optedInHost = shellTrustWarning({
    WORKSPACE_SHELL_ENABLED: '1',
    AUTH_MODE: 'multi_user',
    SHELL_ALLOW_HOST_IN_MULTI_USER: '1',
    SHELL_SANDBOX_MODE: 'host',
  })
  assert.match(optedInHost, /host.*完全信任/iu)
  const docker = shellTrustWarning({ WORKSPACE_SHELL_ENABLED: '1', AUTH_MODE: 'multi_user', SHELL_SANDBOX_MODE: 'docker' })
  assert.match(docker, /Docker.*禁网/iu)
})

test('shellTrustWarning returns null when shell disabled', () => {
  assert.equal(shellTrustWarning({}), null)
  assert.equal(shellTrustWarning({ WORKSPACE_SHELL_ENABLED: '0' }), null)
})

test('warnShellTrust emits a warn log only when shell enabled', () => {
  const calls = []
  const logger = { warn: (...args) => calls.push(args.join(' ')) }

  warnShellTrust({ WORKSPACE_SHELL_ENABLED: '1' }, logger)
  assert.equal(calls.length, 1, 'should warn once when enabled')
  assert.match(calls[0], /WORKSPACE_SHELL_ENABLED/)

  warnShellTrust({}, logger)
  assert.equal(calls.length, 1, 'should not warn when disabled')
})
