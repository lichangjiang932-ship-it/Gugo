import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import JSZip from 'jszip'
import * as XLSX from '@e965/xlsx'
import { loadDirectFilePreview, classifyDirectFile } from '../src/lib/directFilePreview.js'
import { desktopFileReferenceFromUrl } from '../shared/desktopFileReference.js'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-workspace-browser-'))
const root = path.join(temp, 'project')
const outside = path.join(temp, 'outside')
const nested = path.join(root, 'src', 'nested', 'deep', 'more')
fs.mkdirSync(nested, { recursive: true })
fs.mkdirSync(outside)
fs.writeFileSync(path.join(outside, 'outside-secret.md'), 'must stay out of the project')
fs.writeFileSync(path.join(nested, 'same.md'), '# Nested markdown')
fs.writeFileSync(path.join(root, 'same.md'), '# Root markdown')
let junction = false
try {
  fs.symlinkSync(outside, path.join(root, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir')
  junction = true
} catch { /* skip only physical link assertions when host cannot create links */ }

const docs = {
  'code.js': [Buffer.from('export const number = 42'), 'code'],
  'data.csv': [Buffer.from('name,value\nAlpha,7'), 'csv'],
  'report.pdf': [Buffer.from('%PDF-1.4\n%%EOF\n'), 'pdf'],
  'pixel.png': [Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlryLkAAAAASUVORK5CYII=', 'base64'), 'image'],
  'launch.html': [Buffer.from('<!DOCTYPE html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Workspace HTML</h1><img src="diagram.svg"><script>document.body.dataset.bad="script"</script></body></html>'), 'html'],
  'style.css': [Buffer.from('body{color:red}'), 'code'],
  'diagram.svg': [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="20" height="20"/><script>alert(1)</script></svg>'), 'image'],
  'legacy.doc': [Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), 'unsupported'],
}
const word = new JSZip()
word.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Workspace docx</w:t></w:r></w:p></w:body></w:document>')
docs['report.docx'] = [await word.generateAsync({type:'nodebuffer'}), 'docx']
const deck = new JSZip()
deck.file('ppt/slides/slide1.xml', '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>Workspace slide</a:t></a:r></a:p></p:sld>')
docs['slides.pptx'] = [await deck.generateAsync({type:'nodebuffer'}), 'pptx']
const book = XLSX.utils.book_new()
XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Workspace cells', 42]]), 'Data')
docs['cells.xlsx'] = [Buffer.from(XLSX.write(book, {type:'buffer',bookType:'xlsx'})), 'xlsx']
for (const [name, [data]] of Object.entries(docs)) fs.writeFileSync(path.join(root, name), data)
fs.writeFileSync(path.join(root, 'huge.md'), '')
fs.truncateSync(path.join(root, 'huge.md'), 5 * 1024 * 1024)

process.env.APP_DATA_DIR = temp
const { createAppServer } = await import('../server/appServer.js')
const { closeDb } = await import('../server/db.js')
const { issueTestSession } = await import('./helpers/testAuth.js')
const { setApprovalMode } = await import('../server/services/approvalSettingsStore.js')
const server = createAppServer({ getEnv: () => ({}) })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
test.after(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  closeDb()
  fs.rmSync(temp, { recursive: true, force: true })
})

const auth = token => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' })
const post = (endpoint, input, token) => fetch(origin + '/api/local-files/' + endpoint, {
  method: 'POST', headers: auth(token), body: JSON.stringify(input)
})
const owner = issueTestSession({ email: 'workspace-browser-alice@example.com' })
const other = issueTestSession({ email: 'workspace-browser-bob@example.com' })
setApprovalMode({ userId: owner.userId, mode: 'normal' })
setApprovalMode({ userId: other.userId, mode: 'normal' })

let grant
async function grantOwner() {
  const response = await post('grants', {path:temp, accessMode:'read_only'},owner.token)
  assert.equal(response.status, 200)
  grant = (await response.json()).grant
}
async function open(name, token = owner.token, workspacePath = root) {
  const response = await post('workspace-open', {workspacePath, path:name},token)
  if (!response.ok) throw new Error(JSON.stringify(await response.json()))
  return (await response.json()).file
}

test('workspace search covers unopened deep directories, remains within selected root and scopes by owner', async () => {
  await grantOwner()
  const request = (query, token = owner.token, options = {}) => post('workspace-search', { workspacePath:root, query, ...options }, token)
  const denied = await request('same',other.token)
  assert.equal(denied.status, 403)
  const found = await request('same.md')
  assert.equal(found.status,200)
  const results = await found.json()
  assert.equal(results.items.length,2)
  assert.ok(results.items.some(item=>item.relativePath === 'src/nested/deep/more/same.md'))
  assert.ok(results.items.some(item=>item.relativePath === 'same.md'))
  const bounded = await request('same.md',owner.token,{limit:1})
  assert.equal((await bounded.json()).truncated, true)
  const absent = await request('outside-secret')
  assert.deepEqual((await absent.json()).items, [])
  const deniedOpen = await post('workspace-open',{ workspacePath:root,path:path.join(outside,'outside-secret.md')},owner.token)
  assert.equal(deniedOpen.status,403)
  const traversal = await post('workspace-open',{workspacePath:root,path:'../outside/outside-secret.md'},owner.token)
  assert.equal(traversal.status,400)
  if (junction) {
    const escaped = await post('workspace-open',{workspacePath:root,path:path.join(root,'shortcut','outside-secret.md')},owner.token)
    assert.equal(escaped.status,403)
  }
})

test('workspace format routes stream actual fixture bytes and use the existing preview parser without claiming delivery', async () => {
  const seen = []
  for (const [name, [data, kind]] of Object.entries(docs)) {
    const file = await open(name)
    assert.equal(file.filename,name)
    assert.equal(file.workspaceFile,true)
    assert.ok(!file.verifiedLocalFile && !file.retainedLocalFile)
    assert.equal(classifyDirectFile(file),kind)
    assert.equal(file.size,data.length)
    const response = await fetch(origin + file.url + '?token=' + encodeURIComponent(owner.token))
    assert.equal(response.status,200)
    assert.match(response.headers.get('content-disposition'), /^attachment;/)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),data)
    if (['docx','pptx','xlsx','csv','code'].includes(kind)) {
      const preview = await loadDirectFilePreview({file,url:origin+file.url+'?preview=1',fetchImpl:(url,init)=>fetch(url,{...init,headers:auth(owner.token)})})
      assert.equal(preview.kind,kind)
      seen.push(preview)
    }
  }
  assert.ok(seen.some(preview => preview.kind === 'docx' && preview.blocks[0].text === 'Workspace docx'))
  assert.ok(seen.some(preview => preview.kind === 'pptx' && preview.slides[0].title === 'Workspace slide'))
  assert.ok(seen.some(preview => preview.kind === 'xlsx' && preview.sheets[0].rows[0][0] === 'Workspace cells'))
  assert.ok(seen.some(preview => preview.kind === 'csv' && preview.rows[1][0] === 'Alpha'))
  const first = await open('same.md')
  const samePath = await open(path.join(root,'same.md'))
  const second = await open(path.join(nested,'same.md'))
  assert.equal(first.id,samePath.id)
  assert.equal(first.url,samePath.url)
  assert.notEqual(first.id,second.id)
  assert.notEqual(first.url,second.url)
  assert.match(desktopFileReferenceFromUrl(first.url,origin).ticket,/^[A-Za-z0-9_-]{32}$/)
  assert.equal((await fetch(origin+first.url,{headers:auth(other.token)})).status,404)
  assert.equal((await fetch(origin+first.url)).status,401)
  const svg = await open('diagram.svg')
  const inlineSvg = await fetch(origin+svg.url+'?preview=1',{headers:auth(owner.token)})
  assert.match(inlineSvg.headers.get('content-security-policy'),/script-src 'none'/)
  assert.equal(inlineSvg.headers.get('referrer-policy'),'no-referrer')
  await inlineSvg.arrayBuffer()
  const huge = await open('huge.md')
  assert.equal(huge.previewUnavailable,'size')
  assert.equal((await fetch(origin+huge.url+'?preview=1',{headers:auth(owner.token),method:'HEAD'})).status,413)
  const pdf = await open('report.pdf')
  const part = await fetch(origin+pdf.url+'?preview=1',{headers:{...auth(owner.token),Range:'bytes=0-3'}})
  assert.equal(part.status,206)
  assert.equal(await part.text(),'%PDF')
})

test('workspace HTML is static isolated capability content, never full-token iframe content, and grant revocation closes access', async () => {
  const file = await open('launch.html')
  const raw = await fetch(origin+file.url+'?preview=1&token='+encodeURIComponent(owner.token))
  assert.equal(raw.status,400)
  const source = await fetch(origin+file.url+'?preview=1',{headers:auth(owner.token)})
  assert.match(source.headers.get('content-type'), /^text\/plain/)
  const response = await fetch(origin+file.url+'/preview-session',{method:'POST',headers:auth(owner.token)})
  assert.equal(response.status,200)
  const {url} = await response.json()
  assert.match(url,/^\/api\/local-files\/previews\//)
  const rendered = await fetch(origin+url)
  assert.equal(rendered.status,200)
  const csp = rendered.headers.get('content-security-policy')
  assert.match(csp, /script-src 'none'/)
  assert.match(csp, /connect-src 'none'/)
  assert.match(await rendered.text(), /Workspace HTML/)
  const cssUrl = new URL('style.css',origin+url)
  assert.equal(await (await fetch(cssUrl)).text(), 'body{color:red}')
  const svg = await fetch(new URL('diagram.svg',origin+url))
  assert.equal(svg.status,200)
  assert.match(svg.headers.get('content-security-policy'), /script-src 'none'/)
  assert.equal(svg.headers.get('referrer-policy'),'no-referrer')
  await svg.arrayBuffer()
  const arbitrary = new URL('same.md',origin+url)
  assert.equal((await fetch(arbitrary)).status,403)
  const revoke = await fetch(origin+'/api/local-files/grants/'+encodeURIComponent(grant.id),{method:'DELETE',headers:auth(owner.token)})
  assert.equal(revoke.status,200)
  assert.equal((await fetch(origin+file.url,{headers:auth(owner.token)})).status,403)
  assert.equal((await fetch(origin+url)).status,403)
})
