import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import AnswerNavigator from '../../src/pages/ChatSplit/chatMessages/messageRow/AnswerNavigator.jsx'
import EmbeddedBrowser from '../../src/components/EmbeddedBrowser.jsx'
import MarkdownRenderer from '../../src/components/MarkdownRenderer.jsx'

async function setup(t) {
  const dom = new JSDOM('<div id="app"></div>', { url:'http://localhost/', pretendToBeVisual:true })
  const w = dom.window
  Object.assign(globalThis, { window:w, document:w.document, HTMLElement:w.HTMLElement, SVGElement:w.SVGElement,
    CustomEvent:w.CustomEvent, localStorage:w.localStorage, IS_REACT_ACT_ENVIRONMENT:true, requestAnimationFrame:w.requestAnimationFrame.bind(w), cancelAnimationFrame:w.cancelAnimationFrame.bind(w) })
  const copied = []
  Object.defineProperty(w.navigator,'clipboard',{ value:{ writeText:async text=>copied.push(text) } })
  Object.defineProperty(globalThis,'navigator',{ configurable:true, value:w.navigator })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(w.document.getElementById('app'))
  t.after(async()=>{ await act(async()=>root.unmount()); w.close() })
  return { copied, mount:node=>act(async()=>root.render(node)), get:key=>document.querySelector('[data-testid="'+key+'"]') }
}
test('answer outline stays scoped to its own response and ignores heading syntax in code blocks',async t=>{
  const {mount,get}=await setup(t)
  await mount(<div className="chat-assistant-answer"><AnswerNavigator t={k=>k} />
    <MarkdownRenderer>{'## First\n\n### Second\n\n```text\n## Fake\n```\n\n## Third'}</MarkdownRenderer>
  </div>)
  const nav=get('answer-outline')
  await act(async()=>{ nav.open=true; nav.dispatchEvent(new window.Event('toggle')) })
  assert.equal(nav.querySelectorAll('button').length,3)
  await act(async()=>nav.querySelectorAll('button')[2].click())
  assert.equal(nav.open,false)
  assert.equal(document.activeElement.textContent,'Third')
})

test('browser start page filters scoped URLs, focuses the address and can clear local history without navigating',async t=>{
  const { mount,get }=await setup(t)
  const ownerScope = JSON.stringify(['server-a','owner-a'])
  const key = 'gugo:workbench-browser-recent:v2:' + ownerScope
  localStorage.setItem('yma:workbench-browser-recent', JSON.stringify(['https://legacy.invalid/']))
  localStorage.setItem(key,JSON.stringify(['https://example.org/guide?token=private','https://example.org/guide','javascript:bad','file:///private']))
  await mount(<EmbeddedBrowser ownerScope={ownerScope} t={k=>k} />)
  assert.equal(get('embedded-browser-recent').querySelectorAll('li').length,1)
  assert.doesNotMatch(document.body.innerHTML, /legacy\.invalid/)
  assert.match(get('embedded-browser-recent').textContent,/example\.org/)
  assert.doesNotMatch(document.body.innerHTML,/token=private|javascript:bad|file:\/\/\/private/)
  await act(async()=>get('browser-start-focus').click())
  assert.equal(document.activeElement,document.querySelector('input'))
  await act(async()=>get('browser-clear-recent').click())
  assert.equal(get('embedded-browser-recent'),null)
  assert.equal(localStorage.getItem(key),null)
  assert.equal(document.querySelector('iframe'),null)
})

test('frame retry clears failure, keeps isolation and copies the current address',async t=>{
  const { mount,get,copied }=await setup(t)
  await mount(<EmbeddedBrowser t={k=>k} />)
  await act(async()=>window.dispatchEvent(new CustomEvent('workbench-browser:open',{detail:{url:'https://example.org/page'}})))
  const frame=document.querySelector('iframe')
  await act(async()=>frame.dispatchEvent(new window.Event('error')))
  assert.ok(get('embedded-browser-failed'))
  await act(async()=>get('embedded-browser-reload').click())
  assert.equal(get('embedded-browser-failed'),null)
  assert.equal(document.querySelector('iframe').getAttribute('sandbox'),'allow-scripts allow-forms')
  await act(async()=>get('browser-copy-address').click())
  assert.deepEqual(copied,['https://example.org/page'])
})

test('code reader preserves highlighted content, and copy table exports safe tab-separated data',async t=>{
  const { mount,get,copied }=await setup(t)
  const code = Array.from({length:35},(_,i)=>'const item'+i+' = '+i).join('\n')
  await mount(<MarkdownRenderer>{'|Name|Value|\n|---|---|\n|alpha|=1+1|\n\n```js\n'+code+'\n```'}</MarkdownRenderer>)
  await act(async()=>get('output-copy-table').click())
  assert.deepEqual(copied,["Name\tValue\nalpha\t'=1+1"])
  await act(async()=>get('code-focus').click())
  assert.equal(get('code-reader').querySelector('pre code').textContent.trim(),code)
  assert.ok(get('code-reader').querySelector('.hljs-keyword'))
  await act(async()=>get('code-reader-close').click())
  assert.equal(get('code-reader'),null)
  assert.equal(get('code-block-fold').getAttribute('aria-expanded'),'false')
})
