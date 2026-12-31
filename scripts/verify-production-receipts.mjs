import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkContinuousPdf, checkLongPdf, createProductionPdfFixtures, TAB_GEOMETRY_FILE } from './production-receipts-pdf.mjs'
const script = fileURLToPath(import.meta.url)
const checkout = path.resolve(path.dirname(script),'..')
assert.ok(path.isAbsolute(checkout),'production source root must be absolute')
const require = createRequire(path.join(checkout,'package.json'))
const projectImport = rel => import(pathToFileURL(path.join(checkout,rel)).href)
const matchedHtml = process.argv.includes('--matched-html')
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms))
const sessionId='prod-preview-fixture-session'
const turnId='prod-preview-fixture-turn'
const checklistTurnId='prod-checklist-fixture-turn'
const files=[['receipt-pdf',TAB_GEOMETRY_FILE],['receipt-docx','verified-sample.docx'],['receipt-xlsx','verified-sample.xlsx'],['receipt-long-pdf','verified-long.pdf']]
const helperFile=['retained-helper','verification-worknote.txt']
const docxMarker='PRODUCTION_DOCX_RECEIPT_MARKER'
const xlsxMarker='PRODUCTION_XLSX_RECEIPT_MARKER'
const todos=[
  {id:'fixture-read',content:'PRODUCTION_CHECKLIST_READ_MARKER',status:'completed'},
  {id:'fixture-verify',content:'PRODUCTION_CHECKLIST_VERIFY_MARKER',activeForm:'PRODUCTION_CHECKLIST_VERIFY_MARKER',status:'in_progress'},
]
const todoCallId='prod-synthetic-todo-receipt'
const toolTrace=[
  {role:'assistant',content:'',tool_calls:[{id:todoCallId,type:'function',function:{name:'manage_todos',arguments:JSON.stringify({todos})}}]},
  {role:'tool',tool_call_id:todoCallId,name:'manage_todos',content:JSON.stringify({ok:true,todos})},
]

async function createFixtures(root) {
  const dir=path.join(root,'verified-fixture')
  await fs.mkdir(dir,{recursive:true})
  await createProductionPdfFixtures({directory:dir,shortName:files[0][1],longName:files[3][1],pdfLib:require('pdf-lib')})
  const JSZip=require('jszip')
  const zip=new JSZip()
  zip.file('[Content_Types].xml','<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels','<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/document.xml','<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>'+docxMarker+'</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="960" w:right="960" w:bottom="960" w:left="960"/></w:sectPr></w:body></w:document>')
  await fs.writeFile(path.join(dir,files[1][1]),await zip.generateAsync({type:'nodebuffer'}))
  const XLSX=require('@e965/xlsx')
  const wb=XLSX.utils.book_new()
  const sheet=XLSX.utils.aoa_to_sheet([['marker','a','b','total'],[xlsxMarker,17,23]])
  sheet.D2={t:'n',f:'SUM(B2:C2)'}
  sheet['!ref']='A1:D2'
  XLSX.utils.book_append_sheet(wb,sheet,'Sheet1')
  await fs.writeFile(path.join(dir,files[2][1]),XLSX.write(wb,{bookType:'xlsx',type:'buffer'}))
  await fs.writeFile(path.join(dir,helperFile[1]),'SYNTHETIC_INTERMEDIATE_WORKNOTE')
  return dir
}
async function runWorker() {
  assert.ok(process.send && process.connected, 'production verification worker requires parent IPC')
  const root=process.env.APP_DATA_DIR
  assert.equal(process.env.GUGO_LOAD_DOTENV,'0')
  assert.equal(process.env.SERVER_HOST,'127.0.0.1')
  assert.notEqual(process.env.SERVER_PORT,'5175')
  assert.equal(path.dirname(process.env.APP_DB_PATH),root)
  assert.equal(path.dirname(process.env.WORKSPACE_ROOT),root)
  assert.ok(path.basename(root).startsWith('gugo-dot-production-receipts-'))
  assert.equal(path.dirname(process.env.APP_CONFIG_PATH),root)
  assert.equal(path.dirname(process.env.ARTIFACT_DIR),root)
  const {configureHostVerificationPolicy}=await projectImport('server/core/hostVerificationPolicy.js')
  const lease=configureHostVerificationPolicy({projectToolSpecs:()=>[],assertToolCall:()=>false,beforeModelRequest:()=>false})
  const {startRuntimeServer}=await projectImport('server/services/runtimeServerStartup.js')
  let server
  try {
    server=await startRuntimeServer({cwd:root,env:process.env})
    assert.ok(server,'production server missing')
    await server.startupReady
    const {bootstrapAuth}=await projectImport('server/adapters/authAccount.js')
    const owner=bootstrapAuth().user.id
    const {grantLocalPath}=await projectImport('server/services/localFileAccessService.js')
    const {setWorkspaceTrust}=await projectImport('server/services/workspaceTrustService.js')
    const dir=path.join(process.env.WORKSPACE_ROOT,'verified-fixture')
    grantLocalPath({userId:owner,rootPath:dir,accessMode:'read_only'})
    setWorkspaceTrust({userId:owner,rootPath:dir,trusted:true,confirmation:'TRUST_WORKSPACE_CONFIG'})
    const verifiedLocalFiles=await Promise.all(files.map(async([id,filename])=>{
      const fullPath=await fs.realpath(path.join(dir,filename))
      return {id,filename,path:fullPath,size:(await fs.stat(fullPath)).size,verifiedAt:Date.now()}
    }))
    const helperPath=await fs.realpath(path.join(dir,helperFile[1]))
    const retainedLocalFiles=[{id:helperFile[0],filename:helperFile[1],path:helperPath,size:(await fs.stat(helperPath)).size,retainedAt:Date.now()}]
    const {importLegacySessions}=await projectImport('server/services/legacySessionImportService.js')
    const now=Date.now()
    importLegacySessions({userId:owner,sessions:[{id:sessionId,title:'Production synthetic verified receipts',workspacePath:dir,
      createdAt:now,messages:[
        {id:checklistTurnId+':user',role:'user',content:'Synthetic checklist fixture. No model call.',createdAt:now},
        {id:checklistTurnId+':assistant',role:'assistant',content:'PRODUCTION_CHECKLIST_READY',createdAt:now+1,
          modelContext:{version:1,turnId:checklistTurnId,turnCompletedAt:now+1,toolTrace}},
        {id:turnId+':user',role:'user',content:'Synthetic receipt fixture. No model call or external file.',createdAt:now+2},
        {id:turnId+':assistant',role:'assistant',content:'PRODUCTION_RECEIPTS_READY',createdAt:now+3,
          modelContext:{version:1,turnId,turnCompletedAt:now+3,verifiedLocalFiles,retainedLocalFiles}},
      ]}]})
    if (matchedHtml) {
      const { seedOrderPreview } = await projectImport('scripts/matched-html-interaction.mjs')
      await seedOrderPreview(owner)
    }
    process.send?.({ready:true})
    await new Promise(resolve=>{process.once('message',resolve);process.once('disconnect',resolve)})
  } finally {
    try {
      if(server){
        const {gracefulShutdown}=await projectImport('server/core/lifecycle.js')
        assert.equal(await gracefulShutdown(server,{exit:false}),0,'production worker shutdown failed')
      }
    } finally { lease.release() }
  }
}
if(process.argv[2]==='--worker'){
  assert.deepEqual(process.argv.slice(3), matchedHtml ? ['--matched-html'] : [])
  try{await runWorker();process.exit(0)}catch(error){console.error(error?.stack||error);process.exit(1)}
}
assert.deepEqual(process.argv.slice(2), matchedHtml ? ['--matched-html'] : [],
  'Use node scripts/verify-production-receipts.mjs [--matched-html] after npm run build')
const {reserveFreePort}=await projectImport('scripts/smoke-test-desktop-package.mjs')
const {createFileDeliveryEnvironment,prepareFileDeliveryDirectories}=await projectImport('scripts/file-delivery-verification/environment.mjs')
const runRoot=await fs.mkdtemp(path.join(os.tmpdir(),'gugo-dot-production-receipts-'))
let port=await reserveFreePort()
while(port===5175)port=await reserveFreePort()
const origin='http://127.0.0.1:'+port
const env=createFileDeliveryEnvironment({runRoot,projectRoot:checkout,port})
// Strictly local, no .env/model credentials, no shell/git mutation, no user home or DB reuse.
env.WORKSPACE_SHELL_ENABLED='0'
env.WORKSPACE_GIT_MUTATION_ENABLED='0'
env.GUGO_PURE_LOCAL_MODE='1'
delete env.ELECTRON_RUN_AS_NODE
prepareFileDeliveryDirectories(env)
const fixtureDir=await createFixtures(env.WORKSPACE_ROOT)
const report={runRoot,origin,server:'startRuntimeServer production dist',checks:[],assets:[],receipts:[],pageErrors:[],blocked:[]}
try {
  report.sourceCommit=execFileSync('git',['rev-parse','HEAD'],{cwd:checkout,encoding:'utf8'}).trim()
  report.sourceDirty=Boolean(execFileSync('git',['status','--porcelain','--untracked-files=no'],{cwd:checkout,encoding:'utf8'}).trim())
} catch { report.sourceCommit=null }
report.distIndexSha256=createHash('sha256').update(await fs.readFile(path.join(checkout,'dist','index.html'))).digest('hex')
let child,browser,context,page,bootlog=''
async function check(name,fn){
  try{const evidence=await fn();report.checks.push({name,pass:true,evidence});console.log('PASS '+name)}
  catch(error){report.checks.push({name,pass:false,error:String(error?.message||error).slice(0,1000)});console.error('FAIL '+name+' '+error.message)}
}
async function waitFor(fn,label,timeout=18000){
  let last
  const deadline=Date.now()+timeout
  while(Date.now()<deadline){
    try{last=await fn();if(last)return last}catch(error){last=String(error?.message||error)}
    await pause(120)
  }
  throw new Error(label+'; final '+JSON.stringify(last).slice(0,240))
}
const loc=id=>page.getByTestId(id)
const pane=()=>loc('direct-file-pane').filter({visible:true})
async function settleClickTarget(target,label){
  // Closing an earlier execution fold changes transcript height/scroll
  // anchoring. Wait for the actual target's hit geometry to settle across
  // several paints, not a guessed fixed delay or a forced DOM click.
  await target.scrollIntoViewIfNeeded()
  const sample=await target.evaluate(async el=>{
    let previous=null,stable=0,changes=0,first=null,last=null
    const geometry=()=>{
      const r=el.getBoundingClientRect()
      const hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)
      const scroll=el.closest('.chat-scroll-region')
      return {x:r.x,y:r.y,width:r.width,height:r.height,scrollTop:scroll?.scrollTop||0,
        hit:hit===el||el.contains(hit)}
    }
    for(let frame=0;frame<45;frame++){
      await new Promise(resolve=>requestAnimationFrame(resolve))
      last=geometry();first||=last
      const same=previous&&['x','y','width','height','scrollTop'].every(key=>Math.abs(last[key]-previous[key])<.5)
      if(same&&last.hit&&last.width>0&&last.height>0)stable++
      else {if(previous&&!same)changes++;stable=0}
      if(stable>=6)return {stableFrames:stable,changes,first,last}
      previous=last
    }
    return {stableFrames:stable,changes,first,last}
  })
  assert.ok(sample.stableFrames>=6&&sample.last.hit,'interactive target did not settle: '+label+' '+JSON.stringify(sample))
  return sample
}
async function startClickTrace(target){
  await target.evaluate(el=>{
    const controller=new AbortController()
    const events=[]
    const observe=event=>{
      const hit=event.target
      queueMicrotask(()=>events.push({type:event.type,tag:hit?.tagName,
        inside:el===hit||el.contains(hit),trusted:event.isTrusted,prevented:event.defaultPrevented,
        connected:el.isConnected,x:event.clientX,y:event.clientY}))
    }
    for(const type of ['pointerdown','pointerup','click'])document.addEventListener(type,observe,{capture:true,signal:controller.signal})
    globalThis.__productionCardClickTrace={events,controller,el}
  })
}
async function finishClickTrace(){
  return page.evaluate(()=>{
    const trace=globalThis.__productionCardClickTrace
    trace?.controller.abort()
    delete globalThis.__productionCardClickTrace
    return {connected:trace?.el?.isConnected,events:trace?.events}
  }).catch(()=>null)
}
async function openReceipt(index){
  const [id,name]=files[index]
  const card=page.locator('[data-testid="artifact-open-card"][title="'+name+'"]')
  const disclosure=card.locator('xpath=ancestor::details[@data-testid="artifact-reference-disclosure"]')
  if(await disclosure.count()===1 && await disclosure.getAttribute('open')===null)await disclosure.locator('summary').click()
  await card.waitFor({state:'visible',timeout:20000})
  const receiptPath='/api/local-files/verified/'+id
  const href=await card.getAttribute('href')
  assert.equal(new URL(href,origin).pathname,receiptPath,'must be actual verified receipt card')
  // The first receipt click immediately follows the actual checklist
  // collapse. Deliberately do not delay that regression with a settle wait.
  const settled=index===0?await card.evaluate(el=>{
    const r=el.getBoundingClientRect(),hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)
    return {immediateAfterCollapse:true,x:r.x,y:r.y,width:r.width,height:r.height,hit:hit===el||el.contains(hit)}
  }):await settleClickTarget(card,name)
  await startClickTrace(card)
  // Attach rejection handling at creation: a failed click/pane must not
  // leave an unobserved response promise that aborts cleanup and reporting.
  const responsePromise=page.waitForResponse(r=>new URL(r.url()).pathname===receiptPath&&r.request().method()==='GET',{timeout:20000})
    .then(response=>({response}),error=>({error}))
  let response,click
  try{
    await card.click()
    const outcome=await responsePromise
    if(outcome.error)throw outcome.error
    response=outcome.response
    await waitFor(()=>pane().count().then(n=>n===1),'no visible direct-file reader '+name)
  }catch(error){
    click=await finishClickTrace()
    throw new Error(error.message+' geometry='+JSON.stringify(settled)+' click='+JSON.stringify(click))
  }finally{
    if(!click)click=await finishClickTrace()
  }
  assert.ok(click?.events?.some(event=>event.type==='click'&&event.inside&&event.trusted),'no actual trusted click on receipt')
  const active=page.locator('[data-testid="workspace-tab"][aria-selected="true"][data-kind="artifact"]')
  assert.equal(await active.getAttribute('aria-label'),name)
  assert.equal((await active.locator('[data-file-name]').textContent()).trim(),name)
  assert.equal(response.status(),200,'receipt preview not 200')
  const requestHeaders=await response.request().allHeaders()
  const bearer=Boolean(requestHeaders.authorization?.startsWith('Bearer '))
  const queryCredential=new URL(response.url()).searchParams.has('token')
  assert.ok(bearer||queryCredential,'receipt preview did not use authenticated request')
  // Preserve older Office renderer's authorized same-origin URL transport;
  // PDF is stricter and must not put credentials in the query string.
  if(name.endsWith('.pdf'))assert.ok(bearer&&!queryCredential,'PDF must use header auth without a query credential')
  assert.ok((await response.body()).equals(await fs.readFile(path.join(fixtureDir,name))),'received bytes differ from generated fixture')
  return {path:receiptPath,status:response.status(),bytes:(await response.body()).length,mime:response.headers()['content-type'],
    authTransport:bearer?'header':'same-origin-query',clickGeometry:settled,click}
}
async function checkReceiptAuthorization() {
  const receiptPath='/api/local-files/verified/'+files[0][0]
  const noAuth=await fetch(origin+receiptPath+'?turnId='+turnId+'&preview=1')
  assert.equal(noAuth.status,401)
  const invalid=await fetch(origin+receiptPath+'?turnId='+turnId+'&preview=1',{headers:{Authorization:'Bearer invalid-synthetic-fixture'}})
  assert.equal(invalid.status,401)
  const bound=await page.evaluate(async ({receiptPath,turnId})=>{
    const token=sessionStorage.getItem('your-model-atelier:auth-token')||localStorage.getItem('your-model-atelier:auth-token')
    if(!token)return {missingToken:true}
    const headers={Authorization:'Bearer '+token}
    const correct=await fetch(receiptPath+'?turnId='+turnId+'&preview=1',{method:'HEAD',headers,cache:'no-store'})
    const wrongTurn=await fetch(receiptPath+'?turnId=synthetic-unknown-turn&preview=1',{headers,cache:'no-store'})
    const missing=await fetch('/api/local-files/verified/synthetic-missing-receipt?turnId='+turnId+'&preview=1',{headers,cache:'no-store'})
    return {correct:correct.status,mime:correct.headers.get('content-type'),wrongTurn:wrongTurn.status,missing:missing.status}
  },{receiptPath,turnId})
  assert.equal(bound.correct,200)
  assert.match(bound.mime,/application\/pdf/)
  assert.equal(bound.wrongTurn,404)
  assert.equal(bound.missing,404)
  return {anonymous:noAuth.status,invalidCredential:invalid.status,...bound}
}
async function checkFoldedIntermediates() {
  const disclosure=page.getByTestId('artifact-reference-disclosure')
  await disclosure.waitFor({state:'visible',timeout:15000})
  assert.equal(await disclosure.count(),1)
  assert.equal(await disclosure.getAttribute('open'),null,'additional unlinked receipt strip expanded by default')
  const helper=disclosure.locator('[data-testid="artifact-open-card"][title="'+helperFile[1]+'"]')
  assert.equal(await helper.count(),1,'intermediate receipt was lost instead of folded')
  assert.equal(await helper.isVisible(),false,'intermediate chip visible by default')
  assert.equal(new URL(await helper.getAttribute('href'),origin).pathname,'/api/local-files/retained/'+helperFile[0])
  await page.screenshot({path:path.join(runRoot,'folded-intermediate-receipts.png'),animations:'disabled'})
  // A real native summary click, not assigning details.open. Keep narrow
  // fixture-only event evidence if a moving transcript misses the click.
  const summary=disclosure.locator('summary')
  await summary.scrollIntoViewIfNeeded()
  await disclosure.evaluate(el=>{
    const controller=new AbortController()
    const events=[]
    const observe=event=>{
      const target=event.target
      queueMicrotask(()=>events.push({type:event.type,tag:target?.tagName,
        inside:el.contains(target),trusted:event.isTrusted,prevented:event.defaultPrevented,
        open:el.open,connected:el.isConnected}))
    }
    for(const type of ['pointerdown','pointerup','click','toggle'])
      document.addEventListener(type,observe,{capture:true,signal:controller.signal})
    globalThis.__productionDisclosureTrace={controller,events,el}
  })
  try{
    await summary.click()
    await waitFor(()=>disclosure.evaluate(el=>el.open===true),'native file disclosure did not open',10000)
    await helper.waitFor({state:'visible',timeout:10000})
  }catch(error){
    const trace=await disclosure.evaluate(el=>{
      const saved=globalThis.__productionDisclosureTrace
      return {events:saved?.events,sameNode:saved?.el===el,open:el.open}
    })
    throw new Error(error.message+' '+JSON.stringify(trace))
  }finally{
    await page.evaluate(()=>{
      globalThis.__productionDisclosureTrace?.controller?.abort()
      delete globalThis.__productionDisclosureTrace
    })
  }
  assert.equal(await disclosure.getByTestId('artifact-open-card').count(),files.length+1)
  return {closedByDefault:true,retainedIntermediateReachable:true,receiptCount:files.length+1}
}
async function checkSingleChecklist() {
  const toggle=page.getByTestId('execution-toggle')
  await toggle.waitFor({state:'visible',timeout:15000})
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click()
  const note=page.getByTestId('work-note')
  await note.waitFor({state:'visible',timeout:15000})
  assert.equal(await note.count(),1,'fixture checklist duplicated in transcript')
  const fold=note.locator('.work-fold')
  if(await fold.getAttribute('aria-expanded')!=='true')await fold.click()
  const items=note.locator('.work-plan-detail ol li')
  await items.last().waitFor({state:'visible',timeout:10000})
  assert.equal(await items.count(),todos.length)
  const actual=await items.evaluateAll(nodes=>nodes.map(el=>({status:el.dataset.status,text:el.textContent})))
  assert.deepEqual(actual.map(x=>x.status),todos.map(x=>x.status))
  for(let i=0;i<todos.length;i++)assert.ok(actual[i].text.includes(todos[i].content),'missing exact synthetic task marker')
  for(const id of ['header-plan-toggle','header-plan-progress','header-plan-ring','plan-card','conversation-todos']){
    assert.equal(await loc(id).count(),0,'duplicate checklist interface: '+id)
  }
  await page.screenshot({path:path.join(runRoot,'single-checklist.png'),animations:'disabled'})
  await toggle.click()
  await waitFor(()=>toggle.getAttribute('aria-expanded').then(v=>v==='false'),'execution checklist did not collapse')
  // Follow this genuine collapse immediately with the first file click in
  // the production PDF test. The focus transfer must not move its anchor.
  return {inlineLists:1,items:actual.map(x=>x.status),headerDuplicate:false,collapsed:true}
}
try{
  assert.ok(await fs.stat(path.join(checkout,'dist','index.html')).then(s=>s.isFile()))
  const workerArgs = [script, '--worker']
  if (matchedHtml) workerArgs.push('--matched-html')
  child=spawn(process.execPath,workerArgs,{cwd:checkout,env,windowsHide:true,stdio:['ignore','pipe','pipe','ipc']})
  child.stdout.on('data',v=>{bootlog=(bootlog+v).slice(-8000)})
  child.stderr.on('data',v=>{bootlog=(bootlog+v).slice(-8000)})
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('production startup timed out')),90000)
    child.once('error',e=>{clearTimeout(timer);reject(e)})
    child.once('exit',(code)=>{clearTimeout(timer);reject(new Error('production worker stopped '+code))})
    child.once('message',msg=>{clearTimeout(timer);msg?.ready?resolve():reject(new Error('worker not ready'))})
  })
  const assets=await fs.readdir(path.join(checkout,'dist','assets'))
  const workers=assets.filter(x=>/^pdf\.worker.*\.mjs$/u.test(x))
  assert.equal(workers.length,1,'expected one production PDF module worker')
  await check('production static module MIME and absent asset is not SPA HTML',async()=>{
    const worker=await fetch(origin+'/assets/'+workers[0])
    assert.equal(worker.status,200)
    assert.match(worker.headers.get('content-type')||'',/^(?:text|application)\/javascript(?:;|$)/i)
    assert.equal(worker.headers.get('x-content-type-options'),'nosniff')
    assert.ok(Buffer.from(await worker.arrayBuffer()).equals(await fs.readFile(path.join(checkout,'dist','assets',workers[0]))))
    const missing=await fetch(origin+'/assets/not-a-real-module-QA-00000.mjs')
    assert.equal(missing.status,404)
    return {worker:workers[0],mime:worker.headers.get('content-type'),missing:missing.status}
  })
  // This optional gate never downloads a browser or package. CI/maintainers
  // can use an already installed Playwright module and Chromium executable.
  const modulePath=process.env.GUGO_VERIFY_PLAYWRIGHT_MODULE || 'playwright'
  const playwright=createRequire(script)(modulePath)
  const executablePath=process.env.GUGO_VERIFY_BROWSER_PATH
  if(executablePath)assert.ok(path.isAbsolute(executablePath),'Browser executable must be absolute')
  browser=await playwright.chromium.launch({...(executablePath ? {executablePath} : {}),headless:true,
    args:['--disable-background-networking','--no-first-run']})
  report.browserVersion=browser.version()
  context=await browser.newContext({viewport:{width:1440,height:900},acceptDownloads:false})
  await context.route('**/*',async route=>{
    const u=new URL(route.request().url())
    if(u.origin===origin)return route.continue()
    report.blocked.push(u.origin)
    return route.abort()
  })
  page=await context.newPage()
  page.on('pageerror',error=>report.pageErrors.push(String(error.message).slice(0,400)))
  page.on('response',response=>{
    const url=new URL(response.url())
    if(url.origin!==origin)return
    const info={path:url.pathname,status:response.status(),mime:response.headers()['content-type']}
    if(url.pathname.startsWith('/assets/'))report.assets.push(info)
    if(url.pathname.startsWith('/api/local-files/verified/'))report.receipts.push(info)
  })
  await page.goto(origin+'/#/chat',{waitUntil:'domcontentloaded',timeout:90000})
  const session=page.locator('[data-session-row="'+sessionId+'"] [data-session-open]')
  await session.click({timeout:30000})
  await waitFor(()=>session.getAttribute('aria-current').then(v=>v==='page'),'fixture session not selected')
  await check('verified receipt denies anonymous, invalid and wrong-turn access',checkReceiptAuthorization)
  // Separate initial disclosure behavior from subsequent checklist-driven
  // transcript size changes. Both checks use genuine production interactions.
  await check('unlinked intermediate receipt chips are folded but reachable',checkFoldedIntermediates)
  await check('synthetic assistant checklist stays inline without a duplicate header checklist',checkSingleChecklist)
  const pdfDriver={page,pane,loc,openReceipt,report,workers,waitFor,runRoot}
  await check('verified PDF paints distinct pages reached by default wheel scroll, active page tracking, jump and fit zoom',()=>checkContinuousPdf(pdfDriver))
  await page.setViewportSize({width:1440,height:900})
  await check('60-page PDF far jumps and bounded virtualized slots and canvas backing stores',()=>checkLongPdf(pdfDriver))
  await check('verified DOCX card opens actual original package and visible layout marker',async()=>{
    const receipt=await openReceipt(1)
    assert.match(receipt.mime,/wordprocessingml/)
    const frameLoc=pane().getByTestId('docx-layout-frame')
    await frameLoc.waitFor({state:'visible',timeout:20000})
    const section=await waitFor(async()=>{
      for(const frame of page.frames().slice(1)){
        try{
          if(!await(await frame.frameElement()).isVisible())continue
          const p=frame.locator('section.docx').filter({hasText:docxMarker})
          if(await p.count()!==1)continue
          const rect=await p.boundingBox()
          if(rect?.width>40&&rect.height>10&&await p.isVisible())return {width:rect.width,height:rect.height}
        }catch{}
      }
      return false
    },'visible DOCX layout marker missing')
    const bounds=await frameLoc.boundingBox()
    assert.ok(bounds.width>100&&bounds.height>100)
    await page.screenshot({path:path.join(runRoot,'verified-docx.png'),animations:'disabled'})
    return {receipt,section,frameWidth:bounds.width,frameHeight:bounds.height}
  })
  await check('verified workbook card opens actual bytes and calculated cell',async()=>{
    const receipt=await openReceipt(2)
    assert.match(receipt.mime,/spreadsheetml/)
    const active=pane()
    await waitFor(()=>active.innerText({timeout:1000}).then(x=>x.includes(xlsxMarker)),'workbook marker missing')
    const value=active.locator('[data-cell-address="D2"]')
    if(await value.count()===1)assert.equal((await value.innerText()).trim(),'40')
    else{
      const grid=active.getByRole('grid')
      await waitFor(()=>grid.innerText({timeout:1000}).then(x=>/\b40\b/.test(x)),'workbook formula result missing')
    }
    await page.screenshot({path:path.join(runRoot,'verified-workbook.png'),animations:'disabled'})
    return {receipt,formulaResult:40}
  })
  if (matchedHtml) {
    const { checkOrderPreview } = await projectImport('scripts/matched-html-interaction.mjs')
    report.matchedHtml = await checkOrderPreview(page)
    console.log('PASS matched-html-production-interaction')
  }
  await check('no external requests or browser runtime errors',async()=>{
    assert.deepEqual(report.blocked,[])
    assert.deepEqual(report.pageErrors,[])
    return {blocked:report.blocked.length,pageErrors:report.pageErrors.length}
  })
}catch(error){
  report.fatal=String(error?.stack||error).slice(0,4000)
  console.error(report.fatal)
  if(page)await page.screenshot({path:path.join(runRoot,'fatal.png')}).catch(()=>{})
}finally{
  if(browser)await browser.close().catch(()=>{})
  if(child&&child.exitCode===null){
    try{child.send({stop:true})}catch{}
    await Promise.race([new Promise(resolve=>child.once('exit',resolve)),pause(15000)])
    if(child.exitCode===null)child.kill()
  }
  report.workerExit=child?.exitCode
  if(report.fatal||report.checks.some(c=>!c.pass))report.bootlog=bootlog
  await fs.writeFile(path.join(runRoot,'report.json'),JSON.stringify(report,null,2))
  console.log('REPORT '+path.join(runRoot,'report.json'))
  if(report.fatal||report.checks.length!==9||report.checks.some(c=>!c.pass)||report.workerExit!==0)process.exitCode=1
}
