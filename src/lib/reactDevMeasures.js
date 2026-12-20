// React DOM development builds can retain serialized prop diffs in User Timing.
// tests/reactDevMeasures.test.js guards this workaround for facebook/react#34803.
function isReactMeasure(entry) {
  const track = entry.detail?.devtools
  return track?.track === 'Components ⚛' || track?.trackGroup === 'Scheduler ⚛'
}

export function observeReactMeasures() {
  if (!globalThis.PerformanceObserver?.supportedEntryTypes?.includes('measure')) return
  const observer = new PerformanceObserver(list => {
    const names = new Set()
    for (const entry of list.getEntries()) {
      if (names.has(entry.name)) continue
      if (isReactMeasure(entry)) names.add(entry.name)
    }
    for (const name of names) {
      // clearMeasures removes every match, even when an app shares a zero-width-prefixed name.
      if (performance.getEntriesByName(name, 'measure').every(isReactMeasure)) {
        performance.clearMeasures(name)
      }
    }
  })
  observer.observe({ type: 'measure', buffered: true })
  return () => observer.disconnect()
}
