import assert from 'node:assert/strict'
import test from 'node:test'

import { runArtifactValidation } from '../server/services/generatedArtifactValidationProcess.js'

test('artifact validation worker wraps format failures in GeneratedArtifactFormatError', async () => {
  const bytes = () => Buffer.from('this is not a png file', 'utf8')
  await assert.rejects(
    () => runArtifactValidation({ operation: 'validateImage', bytes, args: { extension: 'png', limits: {} } }),
    (error) => {
      assert.equal(error?.name, 'GeneratedArtifactFormatError')
      assert.equal(error?.code, 'ARTIFACT_FORMAT_IMAGE_INVALID')
      return true
    },
  )
})

test('artifact validation worker surfaces unexpected operation failures and cancellation distinctly', async () => {
  await assert.rejects(
    () => runArtifactValidation({ operation: 'unknown-operation', bytes: Buffer.alloc(0), args: {} }),
    /Unknown artifact validation operation/u,
  )

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => runArtifactValidation({ operation: 'validateImage', bytes: Buffer.alloc(0), args: { extension: 'png', limits: {} } }, controller.signal),
    (error) => error?.name === 'AbortError' && error?.code === 'ABORT_ERR' && error?.cancelled === true,
  )
})
