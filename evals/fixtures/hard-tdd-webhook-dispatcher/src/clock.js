export function createRealClock() {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
  }
}

export function createFakeClock(startMs = 1_700_000_000_000) {
  let current = startMs
  const sleeps = []
  return {
    now: () => current,
    advance(ms) {
      current += Math.max(0, Number(ms) || 0)
    },
    async sleep(ms) {
      const wait = Math.max(0, Number(ms) || 0)
      sleeps.push(wait)
      current += wait
    },
    getSleeps: () => sleeps.slice(),
  }
}
