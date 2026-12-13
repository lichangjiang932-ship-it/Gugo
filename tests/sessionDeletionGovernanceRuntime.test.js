import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import Database from 'better-sqlite3'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-session-deletion-governance-'))
process.env.APP_DATA_DIR = path.join(root, 'data')
process.env.APP_DB_PATH = path.join(root, 'data', 'app.db')

const { closeDb, getDb } = await import('../server/db.js')
const { withDiagnosticRuntimeScope } = await import('../server/core/diagnosticRuntimeScope.js')
const { handleSessionRequest } = await import('../server/routes/sessionRoutes.js')
const { handleTurnEventRequest } = await import('../server/routes/turnEventRoutes.js')
const { TurnEngine } = await import('../server/services/TurnEngine.js')
const { createTurnExecutionLeaseCoordinator } = await import('../server/services/turnExecutionLeaseRuntime.js')
const {
  claimTurnExecutionLease,
  getTurnExecutionLease,
  hasActiveTurnExecutionLeaseForSession,
  renewTurnExecutionLease,
} = await import('../server/services/turnExecutionLeaseStore.js')
const { SQLITE_TURN_PERSISTENCE_ADAPTER } = await import('../server/adapters/sqliteTurnPersistenceAdapter.js')
const { issueTestSession } = await import('./helpers/testAuth.js')
const { acquireCompactionArchiveGovernanceLease } = await import(
  '../server/services/compactionArchiveGovernanceRuntime.js'
)
const {
  createCompactionArchiveRecord,
  resolveCompactionArchiveStorage,
} = await import('../server/services/compactionArchiveStore.js')
const {
  recoverPendingSessionDeletion,
  runGovernedSessionDeletion,
} = await import('../server/services/sessionDeletionGovernanceRuntime.js')
const { deleteSession, getSession, upsertSession } = await import('../server/services/sessionStore.js')
const { activateTestCompactionArchivePort } = await import('./helpers/testCompactionArchivePort.js')

const db = getDb()
const controller = activateTestCompactionArchivePort({ env: process.env })

function fixture(label) {
  const sessionId = `session-delete-governance-${label}`
  const { token, userId } = issueTestSession({ email: `${sessionId}@example.com` })
  const { revision } = upsertSession({ id: sessionId, userId, title: label })
  const archive = createCompactionArchiveRecord({
    id: `${sessionId}-archive`,
    userId,
    sessionId,
    archivedMessages: [{ role: 'user', content: `private-${label}` }],
    summaryText: `summary-${label}`,
    db,
    env: process.env,
  })
  const row = db.prepare('SELECT * FROM compaction_archive WHERE id = ?').get(archive.id)
  const archivePath = resolveCompactionArchiveStorage({
    userId,
    id: archive.id,
    storagePath: row.storage_path,
    env: process.env,
  }).fullPath
  const validate = () => db.prepare(`
    SELECT token FROM sessions WHERE user_id = ? AND token = ?
  `).get(userId, sessionId) || null
  const commitDatabaseDeletion = () => {
    db.prepare('DELETE FROM compaction_archive WHERE user_id = ? AND session_id = ?')
      .run(userId, sessionId)
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token = ?').run(userId, sessionId)
    return { deleted: true }
  }
  return { token, userId, sessionId, revision, archive, archivePath, validate, commitDatabaseDeletion }
}

function secondConnection(t) {
  const database = new Database(process.env.APP_DB_PATH, { fileMustExist: true, timeout: 0 })
  database.pragma('foreign_keys = ON')
  t.after(() => database.close())
  return (work) => withDiagnosticRuntimeScope({ database, env: process.env }, work)
}

async function invokeRoute(handler, current, { method, url, body }, ...services) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method, url, headers: { authorization: `Bearer ${current.token}` } })
  const res = {
    writeHead(statusCode) { this.statusCode = statusCode },
    end(payload) { this.payload = JSON.parse(payload) },
  }
  await handler(req, res, ...services)
  return res
}

function acquireWrappedLease(overrides = {}) {
  const lease = acquireCompactionArchiveGovernanceLease()
  const source = lease.port
  const port = Object.freeze({
    id: source.id,
    apiVersion: source.apiVersion,
    governanceApiVersion: source.governanceApiVersion,
    previewDeletion: overrides.previewDeletion || ((input) => source.previewDeletion(input)),
    stageDeletion(input) {
      const staged = source.stageDeletion(input)
      overrides.afterStage?.()
      return staged
    },
    assertDeletionStable: overrides.assertDeletionStable
      || ((input) => source.assertDeletionStable(input)),
    commitDeletion: overrides.commitDeletion || ((input) => source.commitDeletion(input)),
    recoverDeletion: overrides.recoverDeletion || ((input) => source.recoverDeletion(input)),
  })
  return Object.freeze({
    port,
    release: overrides.release
      ? () => overrides.release(lease.release)
      : lease.release,
  })
}

function leaveCommittedDeletionPending(current, message) {
  const acquireGovernanceLease = () => acquireWrappedLease({
    commitDeletion() {
      throw new Error(message)
    },
  })
  assert.throws(
    () => runGovernedSessionDeletion({
      db,
      userId: current.userId,
      sessionId: current.sessionId,
      validate: current.validate,
      commitDatabaseDeletion: current.commitDatabaseDeletion,
    }, { acquireGovernanceLease }),
    (error) => error?.message === message
      && error?.databaseCommitted === true
      && error?.cleanupPending === true,
  )
  return db.prepare(`
    SELECT * FROM user_data_clear_operations WHERE owner_id = ?
  `).get(current.userId)
}

test.after(() => {
  controller.release()
  closeDb()
  fs.rmSync(root, { recursive: true, force: true })
})

test('DELETE refuses a live lease committed on another connection after the HTTP precheck', async (t) => {
  const current = fixture('lease-before-stage')
  const { userId, sessionId, revision, archive, archivePath } = current
  const scope = { userId, sessionId, turnId: 'live-turn' }
  const other = secondConnection(t)
  const admin = {
    ...SQLITE_TURN_PERSISTENCE_ADAPTER.sessionAdmin,
    deleteSession: (input) => deleteSession(input, {
      acquireGovernanceLease: () => acquireWrappedLease({
        previewDeletion: () => assert.fail('an already-live turn must be rejected before preview'),
      }),
    }),
  }
  const response = await invokeRoute(handleSessionRequest, current, {
    method: 'DELETE', url: `/api/sessions/${sessionId}`, body: { expectedRevision: revision },
  }, {
    hasActiveSession() {
      const beforeClaim = hasActiveTurnExecutionLeaseForSession(scope)
      assert.equal(beforeClaim, false)
      assert.equal(other(() => claimTurnExecutionLease({ ...scope, ownerId: 'other-worker' })), true)
      return beforeClaim
    },
  }, admin)

  assert.equal(response.statusCode, 409)
  assert.deepEqual(response.payload.error, { code: 'SESSION_ACTIVE', message: 'session has an active turn' })
  assert.equal(getSession(scope)?.revision, revision)
  assert.equal(getTurnExecutionLease(scope)?.ownerId, 'other-worker')
  assert.equal(fs.existsSync(archivePath), true)
  assert.ok(db.prepare('SELECT id FROM compaction_archive WHERE id = ?').get(archive.id))
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_data_clear_operations').get().count, 0)
})

test('DELETE rechecks a renewed lease in its final write transaction and restores staged data', (t) => {
  const { userId, sessionId, revision, archive, archivePath } = fixture('lease-during-stage')
  const scope = { userId, sessionId, turnId: 'renewed-turn', ownerId: 'other-worker' }
  const other = secondConnection(t)
  const beforeExpiry = Date.now() - 2_000
  assert.equal(other(() => claimTurnExecutionLease({ ...scope, now: beforeExpiry, leaseMs: 1_000 })), true)
  const { fencingToken } = getTurnExecutionLease(scope)
  assert.equal(hasActiveTurnExecutionLeaseForSession(scope), false)
  const archived = fs.readFileSync(archivePath)
  let staged = false
  const acquireGovernanceLease = () => acquireWrappedLease({
    afterStage() {
      assert.equal(fs.existsSync(archivePath), false)
      assert.equal(db.inTransaction, false)
      staged = true
      // Model a heartbeat that captured its clock before expiry but obtained the write slot after staging.
      assert.deepEqual(other(() => renewTurnExecutionLease({ ...scope, fencingToken, now: beforeExpiry })), {
        renewed: true, cancelRequested: false,
      })
      assert.equal(hasActiveTurnExecutionLeaseForSession(scope), true)
    },
  })

  assert.throws(() => deleteSession({ userId, sessionId, expectedRevision: revision }, { acquireGovernanceLease }), {
    code: 'SESSION_ACTIVE', statusCode: 409,
  })
  assert.equal(staged, true)
  assert.equal(getSession(scope)?.revision, revision)
  assert.equal(getTurnExecutionLease(scope)?.fencingToken, fencingToken)
  assert.deepEqual(fs.readFileSync(archivePath), archived)
  assert.ok(db.prepare('SELECT id FROM compaction_archive WHERE id = ?').get(archive.id))
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_data_clear_operations').get().count, 0)
})

test('DELETE ignores expired and unrelated leases; a later claim cannot orphan rows', (t) => {
  const { userId, sessionId, revision, archivePath } = fixture('expired-lease')
  const other = secondConnection(t)
  const scope = { userId, sessionId, turnId: 'expired-turn' }
  const unrelated = { userId, sessionId: `${sessionId}-other`, turnId: 'unrelated-turn' }
  upsertSession({ id: unrelated.sessionId, userId, title: 'Unrelated' })
  const intruder = issueTestSession().userId
  other(() => {
    assert.throws(() => claimTurnExecutionLease({ ...scope, userId: intruder, ownerId: 'wrong-user' }), {
      code: 'SESSION_NOT_FOUND', statusCode: 404,
    })
    assert.equal(claimTurnExecutionLease({ ...scope, ownerId: 'old-worker', now: 1, leaseMs: 1_000 }), true)
    assert.equal(claimTurnExecutionLease({ ...unrelated, ownerId: 'other-worker' }), true)
  })

  assert.deepEqual(deleteSession({ userId, sessionId, expectedRevision: revision }), {
    deleted: true, previousRevision: revision,
  })
  assert.equal(getSession(scope), null)
  assert.equal(fs.existsSync(archivePath), false)
  assert.equal(hasActiveTurnExecutionLeaseForSession(unrelated), true)
  assert.throws(() => other(() => claimTurnExecutionLease({ ...scope, ownerId: 'late-worker' })), {
    code: 'SESSION_NOT_FOUND', statusCode: 404,
  })
  assert.equal(getTurnExecutionLease(scope), null)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM turn_execution_fences WHERE session_id = ?')
    .get(sessionId).count, 0)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
})

for (const boundary of ['before-start-commit', 'before-session-readback', 'before-lease-claim']) {
  test(`HTTP turn admission returns 404 if deletion wins ${boundary}`, async (t) => {
    const current = fixture(boundary)
    const { userId, sessionId, archivePath } = current
    const other = secondConnection(t)
    const { transactions } = SQLITE_TURN_PERSISTENCE_ADAPTER
    const deleteOnOtherConnection = () => other(() => {
      const { revision } = getSession({ userId, sessionId })
      assert.deepEqual(deleteSession({ userId, sessionId, expectedRevision: revision }), {
        deleted: true, previousRevision: revision,
      })
    })
    const engine = new TurnEngine({
      async commitTurnStart(input) {
        const started = await transactions.commitTurnStart(input)
        if (boundary === 'before-session-readback') deleteOnOtherConnection()
        return started
      },
      commitTurnCheckpoint: transactions.commitTurnCheckpoint,
      commitTurnBoundary: transactions.commitTurnBoundary,
      resolveModelBinding: () => ({ modelName: 'test-model', modelProviderId: 'test-provider', env: {} }),
      resolveProjectDirectory() {
        if (boundary === 'before-start-commit') deleteOnOtherConnection()
        return {}
      },
      executionLeases: createTurnExecutionLeaseCoordinator({
        claimLease(scope) {
          if (boundary === 'before-lease-claim') deleteOnOtherConnection()
          return claimTurnExecutionLease(scope)
        },
      }),
      runLoop: () => assert.fail('a losing turn must never execute'),
      scheduleMemoryExtraction: () => {},
    })
    t.after(() => engine.shutdown())

    const response = await invokeRoute(handleTurnEventRequest, current, {
      method: 'POST', url: '/api/turns/run', body: { sessionId, turnId: 'racing-turn', content: 'Test' },
    }, engine)
    assert.equal(response.statusCode, 404)
    assert.equal(response.payload.error.code, 'SESSION_NOT_FOUND')
    assert.equal(engine.eventWriters.size, 0)
    assert.equal(getSession({ userId, sessionId }), null)
    assert.equal(fs.existsSync(archivePath), false)
    for (const table of ['messages', 'turn_events', 'turn_execution_leases', 'turn_execution_fences', 'event_write_failures']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE session_id = ?`).get(sessionId).count, 0)
    }
  })
}

test('a failed database transaction restores staged session archives and releases its journal', () => {
  const current = fixture('rollback')
  assert.throws(
    () => runGovernedSessionDeletion({
      db,
      userId: current.userId,
      sessionId: current.sessionId,
      validate: current.validate,
      commitDatabaseDeletion() {
        throw new Error('injected database failure')
      },
    }),
    /injected database failure/,
  )
  assert.equal(fs.existsSync(current.archivePath), true)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM compaction_archive WHERE id = ?')
    .get(current.archive.id).count, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_data_clear_operations WHERE owner_id = ?')
    .get(current.userId).count, 0)
})

test('a committed session deletion recovers an interrupted archive commit on the next lease', () => {
  const current = fixture('commit-recovery')
  let injected = false
  const acquireFailingCommitLease = () => {
    const lease = acquireCompactionArchiveGovernanceLease()
    const source = lease.port
    const port = Object.freeze({
      id: source.id,
      apiVersion: source.apiVersion,
      governanceApiVersion: source.governanceApiVersion,
      previewDeletion(input) {
        return source.previewDeletion(input)
      },
      stageDeletion(input) {
        return source.stageDeletion(input)
      },
      assertDeletionStable(input) {
        return source.assertDeletionStable(input)
      },
      commitDeletion() {
        injected = true
        throw new Error('injected compaction commit failure')
      },
      recoverDeletion(input) {
        return source.recoverDeletion(input)
      },
    })
    return Object.freeze({ port, release: lease.release })
  }

  assert.throws(
    () => runGovernedSessionDeletion({
      db,
      userId: current.userId,
      sessionId: current.sessionId,
      validate: current.validate,
      commitDatabaseDeletion: current.commitDatabaseDeletion,
    }, { acquireGovernanceLease: acquireFailingCommitLease }),
    (error) => error?.message === 'injected compaction commit failure'
      && error?.databaseCommitted === true
      && error?.cleanupPending === true,
  )
  assert.equal(injected, true)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM compaction_archive WHERE id = ?')
    .get(current.archive.id).count, 0)
  assert.equal(db.prepare(`
    SELECT status FROM user_data_clear_operations WHERE owner_id = ?
  `).get(current.userId).status, 'database_committed')

  const operationId = db.prepare(`
    SELECT operation_id FROM user_data_clear_operations WHERE owner_id = ?
  `).get(current.userId).operation_id
  assert.deepEqual(recoverPendingSessionDeletion({ db }), {
    operationId,
    userId: current.userId,
    sessionId: current.sessionId,
    databaseCommitted: true,
  })
  assert.equal(fs.existsSync(current.archivePath), false)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_data_clear_operations WHERE owner_id = ?')
    .get(current.userId).count, 0)
})

test('pending recovery fails closed when its durable digest no longer matches the staged receipt', () => {
  const current = fixture('receipt-drift')
  const operation = leaveCommittedDeletionPending(current, 'leave receipt drift pending')
  const driftedDigest = operation.compaction_digest === 'f'.repeat(64)
    ? 'e'.repeat(64)
    : 'f'.repeat(64)
  db.prepare(`
    UPDATE user_data_clear_operations SET compaction_digest = ? WHERE operation_id = ?
  `).run(driftedDigest, operation.operation_id)

  assert.throws(
    () => recoverPendingSessionDeletion({ db }),
    (error) => error?.code === 'COMPACTION_ARCHIVE_GOVERNANCE_STAGE_STALE',
  )
  assert.equal(fs.existsSync(current.archivePath), false)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_data_clear_operations').get().count, 1)

  db.prepare(`
    UPDATE user_data_clear_operations SET compaction_digest = ? WHERE operation_id = ?
  `).run(operation.compaction_digest, operation.operation_id)
  assert.equal(recoverPendingSessionDeletion({ db }).databaseCommitted, true)
})

test('runtime rejects an incoherent recovered flag without releasing its durable journal', () => {
  const current = fixture('incoherent-recovery')
  leaveCommittedDeletionPending(current, 'leave incoherent recovery pending')
  const acquireGovernanceLease = () => acquireWrappedLease({
    recoverDeletion(input) {
      return {
        userId: input.userId,
        operationId: input.operationId,
        recovered: false,
        state: 'committed',
        digest: input.expectedDigest,
        stageToken: input.expectedStageToken,
      }
    },
  })

  assert.throws(
    () => recoverPendingSessionDeletion({ db }, { acquireGovernanceLease }),
    (error) => error?.code === 'SESSION_DELETE_RECOVERY_CONFLICT'
      && error?.cleanupPending === true,
  )
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_data_clear_operations').get().count, 1)
  assert.equal(recoverPendingSessionDeletion({ db }).databaseCommitted, true)
})

test('an expired foreign lease can be reclaimed even when its pid was reused', () => {
  const current = fixture('expired-pid-reuse')
  const operation = leaveCommittedDeletionPending(current, 'leave expired lease pending')
  db.prepare(`
    UPDATE user_data_clear_operations
    SET lease_owner = ?, lease_pid = ?, lease_expires_at = ?
    WHERE operation_id = ?
  `).run('foreign-process', process.pid, Date.now() + 60_000, operation.operation_id)
  assert.throws(
    () => recoverPendingSessionDeletion({ db }),
    (error) => error?.code === 'SESSION_DELETE_IN_PROGRESS',
  )

  db.prepare(`
    UPDATE user_data_clear_operations SET lease_expires_at = ? WHERE operation_id = ?
  `).run(Date.now() - 1, operation.operation_id)
  assert.equal(recoverPendingSessionDeletion({ db }).databaseCommitted, true)
})

test('a release failure after durable completion does not turn deletion into an API failure', () => {
  const current = fixture('release-after-commit')
  let releaseCalls = 0
  const acquireGovernanceLease = () => acquireWrappedLease({
    release(release) {
      releaseCalls += 1
      release()
      throw new Error('injected release failure after commit')
    },
  })

  assert.deepEqual(runGovernedSessionDeletion({
    db,
    userId: current.userId,
    sessionId: current.sessionId,
    validate: current.validate,
    commitDatabaseDeletion: current.commitDatabaseDeletion,
  }, { acquireGovernanceLease }), { deleted: true })
  assert.equal(releaseCalls, 1)
  assert.equal(fs.existsSync(current.archivePath), false)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_data_clear_operations').get().count, 0)
})
