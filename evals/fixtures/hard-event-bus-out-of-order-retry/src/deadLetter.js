export function createDeadLetterQueue() {
  const items = []
  return {
    push(entry) {
      items.push(entry)
    },
    list() {
      return [...items]
    },
    remove(eventId) {
      const idx = items.findIndex((item) => item.event.id === eventId)
      if (idx >= 0) items.splice(idx, 1)
    },
    size() {
      return items.length
    },
  }
}
