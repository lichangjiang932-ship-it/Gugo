import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import { observeReactMeasures } from '../src/lib/reactDevMeasures.js'

const require = createRequire(import.meta.url)
const review = 'Recheck facebook/react#34803 and React DOM development User Timing after a prop update. ' +
  'If React clears its own measures, remove src/lib/reactDevMeasures.js and its src/main.jsx hook. ' +
  'Otherwise verify detail.devtools.track / trackGroup and same-name app timings before updating the reviewed version.'

test('React and React DOM upgrades require a review of the development measure workaround', () => {
  const reviewedVersion = '19.2.6'
  const { dependencies } = require('../package.json')
  for (const name of ['react', 'react-dom']) {
    assert.equal(dependencies[name], reviewedVersion, name + ' dependency changed. ' + review)
    assert.equal(require(name + '/package.json').version, reviewedVersion, 'Installed ' + name + ' changed. ' + review)
  }
})

test('React DOM retains component prop diffs and scheduler measures until the observer clears them', async t => {
  const previousEnv = process.env.NODE_ENV
  const dom = new JSDOM('<div id="root"></div>')
  for (const key of ['window', 'document']) {
    const previous = globalThis[key]
    globalThis[key] = dom.window[key]
    t.after(() => {
      if (previous === undefined) delete globalThis[key]
      else globalThis[key] = previous
    })
  }
  t.after(() => {
    dom.window.close()
    if (previousEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousEnv
  })
  process.env.NODE_ENV = 'development'
  const { createElement } = require('react')
  const { flushSync } = require('react-dom')
  const { createRoot } = require('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root'))
  function TimingProbe({ content }) {
    return createElement('span', null, content)
  }
  try {
    for (const content of ['first', 'second']) {
      flushSync(() => root.render(createElement(TimingProbe, { content })))
    }
    await setImmediate()
    // Mount is conditional and Update can become Update Blocked depending on elapsed time.
    const entries = performance.getEntriesByType('measure')
    const components = entries.filter(entry => entry.detail?.devtools?.track === 'Components ⚛')
    const scheduler = entries.filter(entry => entry.detail?.devtools?.trackGroup === 'Scheduler ⚛')
    const component = components.find(entry => entry.name === '\u200bTimingProbe')
    assert.ok(component?.detail.devtools.properties?.some(([key]) => key === 'Changed Props'), review)
    assert.ok(scheduler.length > 0, review)

    const disconnect = observeReactMeasures()
    t.after(disconnect)
    await setImmediate()
    for (const { name } of [...components, ...scheduler]) {
      assert.equal(performance.getEntriesByName(name, 'measure').length, 0, name + ' was retained. ' + review)
    }
  } finally {
    root.unmount()
    await setImmediate()
  }
})

test('development rendering releases React prop diffs while preserving app timings and marks', async t => {
  const component = '\u200bMessageRow'
  const shared = '\u200bSharedRow'
  const measure = (name, devtools) => performance.measure(name, { start: 0, detail: { devtools } })
  const count = name => performance.getEntriesByName(name, 'measure').length
  t.after(() => {
    for (const name of [component, shared, 'Render', 'Commit', 'first-token']) performance.clearMeasures(name)
    performance.clearMarks('Render')
  })
  const props = { track: 'Components ⚛', properties: [['Changed Props', 'content']] }
  const scheduler = { trackGroup: 'Scheduler ⚛' }
  performance.mark('Render')
  measure('Commit', { track: 'app' })
  measure('first-token', { track: 'app' })
  const disconnect = observeReactMeasures()
  t.after(disconnect)
  for (let i = 0; i < 100; i++) measure(component, props)
  measure(shared, props)
  performance.measure(shared)
  measure('Render', scheduler)
  measure('Commit', scheduler)
  await setImmediate()
  assert.equal(count(component), 0)
  assert.equal(count('Render'), 0)
  assert.equal(performance.getEntriesByName('Render', 'mark').length, 1)
  assert.equal(count('first-token'), 1)
  assert.equal(count('Commit'), 2)
  assert.equal(count(shared), 2)
  disconnect()
  measure(component, props)
  await setImmediate()
  assert.equal(count(component), 1)
})
