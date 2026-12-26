// @ts-check
export const MAX_DYNAMIC_SKILLS_PER_TURN = 8
export const DYNAMIC_SKILL_SYSTEM_MARKER = '[HOST-VERIFIED SKILL ACTIVATION]'

/** @param {Array<{role?: string, content?: unknown}>} messages @param {string} skillId */
export function hasRuntimeSkillActivationBlock(messages, skillId) {
  const prefix = `${DYNAMIC_SKILL_SYSTEM_MARKER}\n\nskill_id=${JSON.stringify(String(skillId || ''))}\n`
  return (Array.isArray(messages) ? messages : []).some((message) => (
    message?.role === 'system' && String(message?.content || '').startsWith(prefix)
  ))
}
