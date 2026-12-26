import { createDeliveryContext, deliveryRequirements, planProposalInstruction } from './subagentDeliveryHandoff.js'

// This mapping belongs to the host, never to a model-supplied Agent argument.
// All roles stay on one user-owned provider revision. Only host-projected typed
// observations and bounded check proposals cross roles; peer prose does not.
export function deliveryCycle(request) {
  const goal = String(request.prompt || '').trim()
  if (!goal || request.subagent_type !== 'general' || request.tasks != null
    || (request.isolation && request.isolation !== 'inherit')) {
    throw new TypeError('delivery_cycle requires a general task in the current workspace without nested tasks')
  }
  const requirements = deliveryRequirements(goal)
  const stage = (type, description, instructions, dependsOn, deliveryStage) => ({
    subagent_type: type, description, prompt: goal + '\n' + instructions, dependsOn,
    deliveryStage, deliveryGoal: goal, deliveryRequirements: requirements,
    ...(deliveryStage === 'plan' ? { deliveryContext: createDeliveryContext(planProposalInstruction(requirements)) } : {}),
  })
  return [
    stage('plan', 'Plan', 'Read only. Identify scope, prerequisites, constraints and acceptance checks. Flag unclear requirements.', [], 'plan'),
    stage('general', 'Implement', 'Work only within the requested scope and existing permissions. Independently inspect current files. Make the minimal change and run relevant checks. Record unresolved issues.', [1], 'implement'),
    stage('explore', 'Review', 'Read only. Independently inspect the resulting files and tests against the original goal. Distinguish observed evidence from checks still needed. Never assume tests passed.', [2], 'review'),
  ]
}

export function bindRoleModels(tasks, { userId, resolveModelBinding }, env = process.env) {
  let policy
  try { policy = JSON.parse(env.GUGO_SUBAGENT_ROLE_MODELS || 'null') } catch {
    throw new TypeError('Invalid role model policy')
  }
  if (!policy || policy.userId !== userId || typeof policy.providerId !== 'string' || !policy.providerId.trim()
    || !Number.isSafeInteger(policy.configRevision) || policy.configRevision < 1) {
    throw new TypeError('No permitted role model policy for this user')
  }
  // Preflight the entire batch before the first member starts. The normal
  // subagent runtime resolves each pinned binding again immediately before use.
  return tasks.map(task => {
    const modelName = policy[task.type]
    if (typeof modelName !== 'string' || !modelName.trim() || modelName.length > 200 || /[\p{Cc}]/u.test(modelName)) {
      throw new TypeError('Missing role model assignment')
    }
    const { providerId, configRevision } = policy
    const binding = resolveModelBinding({ userId, providerId, configRevision, modelName, requirePersistedBinding: true })
    if (binding?.providerId !== providerId || binding.configRevision !== configRevision || binding.modelName !== modelName) {
      throw new TypeError('Role model binding changed')
    }
    return { ...task, modelName, modelProviderId: providerId, modelConfigRevision: configRevision, assignedModel: modelName }
  })
}
