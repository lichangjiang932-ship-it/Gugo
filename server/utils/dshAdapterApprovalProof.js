import { createHash } from 'node:crypto'
import { DSH_ADAPTER_TOOL_NAME } from './dshAdapterToolContract.js'
import { isCurrentDshAdapterTool, observeDshAdapterRevocation } from './toolSchemaDynamicRegistry.js'

// This is a process-local, one-use capability minted only after the existing
// durable approval gate revalidates a terminal human decision. A model tool
// argument or a direct executor caller cannot manufacture a proof by giving an
// arbitrary approval ID or JSON-shaped object.
const proofs = new WeakMap()
const admissions = new Map()
const MAX_ADMISSIONS = 4096
const fields = ['userId', 'origin', 'jobId', 'stepId', 'sessionId', 'toolName']

// The DSH source schema is preserved on the wire; the host independently
// bounds proof input and stores only its canonical digest, never a copied
// potentially multi-megabyte approval argument tree.
function argsDigest(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || typeof Object.getOwnPropertyDescriptor(args, 'name')?.value !== 'string') return null
  let nodes = 0, chars = 0
  try {
    const json = JSON.stringify(args, (key, value) => {
      if (++nodes > 10_000 || key.length > 32_768) throw new Error('oversize approval')
      chars += Buffer.byteLength(key, 'utf8')
      if (typeof value === 'string') {
        if (value.length > 32_768) throw new Error('oversize approval')
        chars += Buffer.byteLength(value, 'utf8')
      }
      if (chars > 262_144) throw new Error('oversize approval')
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
      }
      return value
    })
    if (Buffer.byteLength(json, 'utf8') > 262_144) return null
    return createHash('sha256').update(json).digest('hex')
  } catch { return null }
}

observeDshAdapterRevocation(registration => {
  for (const [id, admission] of admissions) {
    if (admission.scope.userId === registration.userId && admission.registrationId === registration.registrationId) {
      discardDshAdapterApprovalAdmission(id)
    }
  }
})

// Bind the actual pending-inbox row at creation, not when an old approval is
// read. This scope is intentionally process-local: after restart/no admission,
// the fixture cannot consume a legacy approval for another registration/call.
export function admitDshAdapterApproval({ approval, toolCallId, dynamicToolRegistrationId } = {}) {
  for (const [id, admission] of admissions) {
    if (admission.expiresAt < Date.now()) discardDshAdapterApprovalAdmission(id)
  }
  if (!approval?.id || approval.toolName !== DSH_ADAPTER_TOOL_NAME || approval.status !== 'pending'
    || !toolCallId || !dynamicToolRegistrationId || admissions.has(approval.id)
    || admissions.size >= MAX_ADMISSIONS
    || !isCurrentDshAdapterTool(DSH_ADAPTER_TOOL_NAME, { userId: approval.userId, registrationId: dynamicToolRegistrationId })) return false
  admissions.set(approval.id, {
    scope: Object.fromEntries(fields.map(field => [field, approval[field] ?? null])),
    toolCallId, registrationId: dynamicToolRegistrationId,
    expiresAt: (approval.expiresAt || Date.now()) + 86_400_000,
    token: null,
  })
  return true
}

export function discardDshAdapterApprovalAdmission(approvalId) {
  const admission = admissions.get(approvalId)
  if (admission?.token) proofs.delete(admission.token)
  admissions.delete(approvalId)
}

export function mintDshAdapterApprovalProof({ approval, expected, args } = {}) {
  const admission = admissions.get(approval?.id)
  const digest = argsDigest(args)
  if (!admission || admission.expiresAt < Date.now()
    || !approval || !expected || approval.toolName !== DSH_ADAPTER_TOOL_NAME
    || !['approved', 'edited'].includes(approval.status) || approval.decidedBy !== approval.userId
    || fields.some(field => (approval[field] ?? null) !== (expected[field] ?? null)
      || admission.scope[field] !== (expected[field] ?? null))
    || admission.toolCallId !== expected.toolCallId || admission.registrationId !== expected.dynamicToolRegistrationId
    || !digest || argsDigest(approval.effectiveArgs) !== digest
    || !isCurrentDshAdapterTool(DSH_ADAPTER_TOOL_NAME, {
      userId: approval.userId, registrationId: expected.dynamicToolRegistrationId,
    })) return null
  if (admission.token) return admission.token
  const token = Object.freeze({})
  admission.token = token
  proofs.set(token, Object.freeze({
    ...Object.fromEntries(fields.map(field => [field, expected[field] ?? null])),
    toolCallId: expected.toolCallId, registrationId: expected.dynamicToolRegistrationId,
    argsDigest: digest, approvalId: approval.id,
  }))
  return token
}

export function consumeDshAdapterApprovalProof(token, { job, step, name, args, toolCallId, dynamicToolRegistrationId, dshAdapterApprovalScope } = {}) {
  const proof = token && typeof token === 'object' ? proofs.get(token) : null
  if (!proof) return false
  const admission = admissions.get(proof.approvalId)
  discardDshAdapterApprovalAdmission(proof.approvalId)
  if (!admission || admission.token !== token || admission.expiresAt < Date.now()) return false
  const scope = dshAdapterApprovalScope || {}
  return name === DSH_ADAPTER_TOOL_NAME && job?.userId === proof.userId
    && toolCallId === proof.toolCallId && dynamicToolRegistrationId === proof.registrationId
    && fields.every(field => (scope[field] ?? null) === proof[field])
    && (proof.origin === 'chat' ? job.id === proof.stepId && job.sessionId === proof.sessionId
      : job.id === proof.jobId && step?.id === proof.stepId)
    && argsDigest(args) === proof.argsDigest
    && isCurrentDshAdapterTool(name, { userId: proof.userId, registrationId: proof.registrationId })
}

export function discardDshAdapterApprovalProof(token) {
  const proof = token && typeof token === 'object' ? proofs.get(token) : null
  if (proof) discardDshAdapterApprovalAdmission(proof.approvalId)
}
