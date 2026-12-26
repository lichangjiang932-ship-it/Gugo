import assert from 'node:assert/strict'
import { verifyPreservedWorkspace } from './matched-fixture-common.mjs'

assert.ok(['matched-approval-denied','matched-plan-refusal'].includes(process.argv[2]), 'unknown preservation scenario')
verifyPreservedWorkspace(process.cwd())
