import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import WorkbenchFiles from '../../src/pages/ChatSplit/rightWorkbench/WorkbenchFiles.jsx'
import DirectFilePreview from '../../src/pages/ChatSplit/preview/DirectFilePreview.jsx'
import { translateKey } from '../../src/i18n/translations.js'

const t = (key, values = {}) => translateKey(key, 'zh').replace(/\{(\w+)\}/g, (_, name) => values[name])
const workspacePath = 'D:\\project'
const fixture = {
  id: 'workspace-' + 'a'.repeat(64), workspaceFile:true,
  filename:'report.pdf', type:'pdf', mimeType:'application/pdf',
  path:workspacePath+'\\deep\\one\\two\\report.pdf', relativePath:'deep/one/two/report.pdf',
  size:42,url:'/api/local-files/workspace-file/'+'a'.repeat(32),
}
function setup(context) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>',{url:'http://localhost/chat'})
  globalThis.window=dom.window
  globalThis.document=dom.window.document
  globalThis.HTMLElement=dom.window.HTMLElement
  globalThis.SVGElement=dom.window.SVGElement
  dom.window.HTMLElement.prototype.attachEvent=()=>{}
  dom.window.HTMLElement.prototype.detachEvent=()=>{}
  globalThis.IS_REACT_ACT_ENVIRONMENT=true
  const element=document.getElementById('root')
  const root=createRoot(element)
  context.after(async()=>{await act(async()=>root.unmount());dom.window.close()})
  return {dom,element,root}
}

test('workspace picker searches the authorized project and opens the selected file through the shared artifact callback', async context=>{
  const {dom,element,root}=setup(context)
  const opened=[]
  const requests=[]
  context.mock.method(globalThis,'fetch',async (url,options)=>{
    const body=JSON.parse(options.body)
    requests.push({url,body,signal:options.signal})
    if (url==='/api/tools/fs/list') return Response.json({entries:[{name:'deep',type:'directory'}]})
    if (url==='/api/local-files/workspace-search') return Response.json({ok:true,items:[{kind:'file',name:fixture.filename,path:fixture.path,relativePath:fixture.relativePath}],truncated:false})
    assert.equal(url,'/api/local-files/workspace-open')
    return Response.json({ok:true,file:fixture})
  })
  await act(async()=>root.render(<WorkbenchFiles artifacts={[]} workspacePath={workspacePath} onOpenArtifact={value=>opened.push(value)} t={t}/>))
  const browse=element.querySelector('[data-testid="workbench-files-toggle"]')
  browse.focus()
  await act(async()=>browse.click())
  assert.equal(element.querySelector('[data-testid="workbench-tree-root"]').textContent, 'project')
  assert.match(element.querySelector('[data-testid="diff-file-list"]').className, /\bw-full\b/)
  const pane=element.querySelector('[data-testid="workbench-files"]')
  assert.equal(pane.hasAttribute('inert'),false,'the uncovered tree and other panes remain interactive')
  assert.ok(browse.closest('[inert][aria-hidden="true"]'),'covered controls leave the tab and accessibility trees')
  assert.equal(pane.querySelectorAll(':scope > [inert]').length,2,'both toolbar and file results are covered')
  const search=element.querySelector('[data-testid="diff-file-list"] input')
  assert.equal(document.activeElement,search)
  await act(async()=>search.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})))
  assert.equal(pane.querySelector('[inert]'),null)
  assert.equal(document.activeElement,browse,'Escape restores focus after the opener is no longer inert')
  await act(async()=>browse.click())
  const input=element.querySelector('[data-testid="diff-file-list"] input')
  await act(async()=>{
    const propsKey=Object.keys(input).find(key=>key.startsWith('__reactProps$'))
    input[propsKey].onChange({target:{value:'report.pdf'}})
  })
  const button=element.querySelector('[data-testid="diff-file-list-row"]')
  assert.equal(button.title,fixture.relativePath)
  await act(async()=>button.click())
  assert.equal(requests.find(request=>request.url.endsWith('workspace-search')).body.workspacePath,workspacePath)
  assert.equal(requests.at(-1).body.path,fixture.path)
  assert.equal(opened.length,1)
  assert.equal(opened[0].directFile.id,fixture.id)
  assert.equal(opened[0].directFile.workspaceFile,true)
  assert.equal(element.querySelector('[data-testid="workbench-file-content"]'),null)
})

test('workspace native preview checks denied HTTP response and never mounts a false-ready PDF or image', async context=>{
  const {element,root}=setup(context)
  let method=''
  context.mock.method(globalThis,'fetch',async (_url,options)=>{
    method=options.method
    return new Response('',{status:403})
  })
  await act(async()=>root.render(<DirectFilePreview file={fixture} url={fixture.url+'?preview=1'} t={t}/>))
  assert.equal(method,'HEAD')
  assert.equal(element.querySelector('iframe'),null)
  assert.match(element.textContent,/403/u)
})

test('workspace markdown renders text without automatically fetching images, and oversized files stay fallback-only', async context=>{
  const {element,root}=setup(context)
  const requests=[]
  context.mock.method(globalThis,'fetch',async url=>{
    requests.push(url)
    return new Response('# A workspace note\n\n![tracking](https://example.invalid/track.png)')
  })
  const markdown={...fixture,type:'md',filename:'note.md',mimeType:'text/markdown'}
  await act(async()=>root.render(<DirectFilePreview file={markdown} url={markdown.url} t={t}/>))
  assert.equal(element.querySelector('h1').textContent,'A workspace note')
  assert.equal(element.querySelectorAll('img').length,0)
  assert.match(element.querySelector('[data-testid="workspace-markdown-image-blocked"]').textContent,/tracking/u)
  assert.equal(requests.length,1)
  await act(async()=>root.render(<DirectFilePreview file={{...markdown,previewUnavailable:'size'}} url={markdown.url} t={t}/>))
  assert.equal(element.querySelector('[data-error-code]').getAttribute('data-error-code'),'WORKSPACE_FILE_PREVIEW_TOO_LARGE')
  assert.equal(requests.length,1)
})


test('CSV preserves trailing columns beyond the heading and long text wraps in preview mode', async context => {
  const { element, root } = setup(context)
  const longText = 'A workspace text file '.repeat(30)
  context.mock.method(globalThis, 'fetch', async url => new Response(String(url).includes('/long.txt') ? longText : 'id;note\n1;hello;extra'))
  await act(async () => root.render(<DirectFilePreview file={{ filename: 'extra.csv' }} url="/test.csv" t={t} />))
  const grid = element.querySelector('[role="grid"]')
  assert.ok(grid, 'CSV uses the shared workbook grid')
  assert.equal(grid.querySelectorAll('[role="columnheader"]')[2].textContent, 'C')
  assert.equal(grid.querySelector('[data-cell="A1"]').textContent, 'id')
  assert.equal(grid.querySelector('[data-cell="B1"]').textContent, 'note')
  assert.equal(grid.querySelector('[data-cell="C1"]').textContent, '')
  const trailing = grid.querySelector('[data-cell="C2"]')
  assert.equal(trailing.textContent, 'extra')
  assert.equal(trailing.getAttribute('aria-colindex'), '3')
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowDown']) {
    await act(async () => grid.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
  }
  assert.equal(element.querySelector('.sheet-address').textContent, 'C2')
  assert.equal(element.querySelector('.sheet-formula input').value, 'extra')
  assert.equal(trailing.getAttribute('aria-selected'), 'true')
  await act(async () => root.render(<DirectFilePreview file={{ filename: 'long.txt' }} url="/long.txt" t={t} />))
  const text = element.querySelector('pre')
  assert.equal(text.dataset.wrap, 'true')
  assert.equal(text.textContent, longText)
})
