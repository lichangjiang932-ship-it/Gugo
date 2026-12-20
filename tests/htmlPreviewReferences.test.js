import assert from 'node:assert/strict'
import test from 'node:test'
import { htmlArtifactAssetIds } from '../server/services/htmlArtifactAssets.js'
import { localPreviewReferences, parsePreviewReferences } from '../server/services/htmlPreviewReferences.js'

function local(source, types) {
  const css = (value) => [{ kind: 'css', value }]
  const script = (value) => [{ kind: 'inline', value }]
  return localPreviewReferences(parsePreviewReferences(source), css, script, types)
}

test('reference order, inert markup, namespaced attributes and script policies match preview rules', () => {
  const source = `<body style="color:red">
    <template><img src="hidden"></template><noscript><img src="a&amp;b" src="ignored"></noscript>
    <input type="IMAGE" src="button"><input src="ignored">
    <svg><image xlink:href="legacy" href="modern"/><use xlink:href="symbol"/></svg>
    <picture><source srcset="one 1x, two 2x"></picture><img srcset="three 2x">
    <link rel="alternate stylesheet" href="sheet"><style>body{color:green}</style>
    <script src="">ignored</script><script type="module; charset=utf-8">run()</script>
    <script type="application/json">data</script></body>`
  const expected = [
    ['image', 'a&b'], ['image', 'button'], ['image', 'modern'], ['image', 'legacy'],
    ['resource', 'symbol'], ['image', 'one'], ['image', 'two'], ['resource', 'three'],
    ['style', 'sheet'], ['css', 'color:red'], ['css', 'body{color:green}'], ['inline', 'run()'],
  ].map(([kind, value]) => ({ kind, value }))
  assert.deepEqual(local(source, new Set(['module'])), expected)
  assert.deepEqual(local(source), [...expected, { kind: 'inline', value: 'data' }])
})

test('chunk boundaries preserve decoded attributes, Unicode, raw script and CSS references', () => {
  const boundary = 64 * 1024
  const split = (before, after) => ' '.repeat(boundary - before.length) + before + after
  const entity = split('<img src="gugo-asset&#5', '8;//hero">')
  assert.deepEqual(htmlArtifactAssetIds(entity), ['hero'])
  assert.deepEqual(local(entity), [{ kind: 'image', value: 'gugo-asset://hero' }])
  const script = split('<script>run()</scr', 'ipt><img src="after">')
  assert.deepEqual(local(script), [{ kind: 'image', value: 'after' }, { kind: 'inline', value: 'run()' }])
  const unicode = split('<img src="\ud83d', '\ude00.png">')
  assert.deepEqual(local(unicode), [{ kind: 'image', value: '\ud83d\ude00.png' }])
  const data = 'x'.repeat(3 * boundary)
  const html = '<img src="' + data + '"><style>/*' + data + '*/a{background:url(gugo-asset://bg)}</style>'
  assert.deepEqual(htmlArtifactAssetIds(html), ['bg'])
  assert.equal(local(html)[0].value, data)
})
