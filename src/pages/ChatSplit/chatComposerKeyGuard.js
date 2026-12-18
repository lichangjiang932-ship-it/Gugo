import { isCompositionEvent as isChatCompositionEvent } from '../../lib/compositionEvent.js'
export { isChatCompositionEvent }

export function shouldSubmitChatKey(event = {}) {
  if (isChatCompositionEvent(event)) return false
  return event.key === 'Enter' && event.shiftKey !== true
}

export function initialComposerComposition() {
  return { active: false, ended: false, confirmDown: false, confirmReleased: false }
}

function isPhysicalEnter(event) {
  return event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter'
}

export function composerKeyIsComposing(event, composition) {
  const native = event.nativeEvent
  const active = composition.active || event.isComposing === true || native?.isComposing === true
  const legacy = [event.keyCode, event.which, native?.keyCode, native?.which].some(value => Number(value) === 229)
  // Some Windows IMEs keep reporting 229 on a later physical Enter. It is
  // still a candidate key until the composition ended AND the prior Enter
  // was released. With no such evidence the old fail-closed behavior wins.
  const releasedEnter = !active && legacy && composition.ended
    && composition.confirmReleased && !composition.confirmDown && event.key === 'Enter' && event.repeat !== true
  const heldCandidate = composition.confirmDown && isPhysicalEnter(event)
  const blocked = active || heldCandidate || (legacy && !releasedEnter)
  if (blocked && isPhysicalEnter(event) && (active || composition.ended)) composition.confirmDown = true
  return blocked
}

export function releaseComposerKey(event, composition) {
  if (!isPhysicalEnter(event) || !composition.confirmDown) return
  composition.confirmDown = false
  composition.confirmReleased = true
}
