// Only these host-generated categories may leave the claim audit as diagnostics.
export const FINAL_ANSWER_AUDIT_CODE = Object.freeze({
  contradictedTests: 'contradicted_test_pass_claim',
  unverifiedTests: 'unverified_test_pass_claim',
  unverifiedFileMutation: 'unverified_file_mutation_claim',
  objectiveCheckContradiction: 'semantic_objective_check_contradiction',
  scopedAssertionCountMismatch: 'scoped_assertion_count_mismatch',
  visualVerificationMissing: 'visual_verification_missing',
})

export const FINAL_ANSWER_CLAIM_REJECTED_PHASE = 'final_answer_claim_rejected'
export const FINAL_ANSWER_EVIDENCE_CONTRADICTION = 'FINAL_ANSWER_EVIDENCE_CONTRADICTION'

const ALLOWED_CODES = new Set(Object.values(FINAL_ANSWER_AUDIT_CODE))
export const isFinalAnswerAuditCode = value => ALLOWED_CODES.has(value)

// Separate, host-generated diagnostics for an invalid answer-only handoff.
export const HOST_EDIT_HANDOFF_REPLY_INVALID = 'HOST_EDIT_HANDOFF_REPLY_INVALID'
export const HOST_EDIT_HANDOFF_REJECTED_PHASE = 'host_edit_handoff_rejected'
export const HOST_EDIT_HANDOFF_ISSUE = Object.freeze({
  emptyText: 'empty_visible_text',
  truncated: 'truncated_reply',
  toolProposal: 'unexpected_tool_proposal',
})
/** @type {ReadonlySet<string>} */
const HANDOFF_ISSUES = new Set(Object.values(HOST_EDIT_HANDOFF_ISSUE))
/** @param {unknown} value */
export const isHostEditHandoffIssue = value => typeof value === 'string' && HANDOFF_ISSUES.has(value)
