import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
const script = fileURLToPath(import.meta.url)
const checkout = path.resolve(path.dirname(script),'..')
assert.ok(path.isAbsolute(checkout),'production source root must be absolute')
const require = createRequire(path.join(checkout,'package.json'))
const projectImport = rel => import(pathToFileURL(path.join(checkout,rel)).href)
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms))
const sessionId='prod-preview-fixture-session'
const turnId='prod-preview-fixture-turn'
const files=[['receipt-pdf','verified-sample.pdf'],['receipt-docx','verified-sample.docx'],['receipt-xlsx','verified-sample.xlsx']]
const pdfMarker1='PRODUCTION_PDF_PAGE_ONE'
const pdfMarker2='PRODUCTION_PDF_PAGE_TWO'
const docxMarker='PRODUCTION_DOCX_RECEIPT_MARKER'
const xlsxMarker='PRODUCTION_XLSX_RECEIPT_MARKER'

async function createFixtures(root) {
  const dir=path.join(root,'verified-fixture')
  await fs.mkdir(dir,{recursive:true})
  const {PDFDocument,StandardFonts,rgb}=require('pdf-lib')
  const pdf=await PDFDocument.create()
  const font=await pdf.embedFont(StandardFonts.Helvetica)
  const one=pdf.addPage([360,240])
  one.drawText(pdfMarker1,{x:20,y:178,size:15,font})
  one.drawRectangle({x:32,y:35,width:105,height:45,color:rgb(.78,.1,.16)})
  const two=pdf.addPage([360,240])
  two.drawText(pdfMarker2,{x:20,y:175,size:15,font})
  two.drawRectangle({x:185,y:34,width:110,height:45,color:rgb(.08,.25,.82)})
  await fs.writeFile(path.join(dir,files[0][1]),await pdf.save())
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
    const {importLegacySessions}=await projectImport('server/services/legacySessionImportService.js')
    const now=Date.now()
    importLegacySessions({userId:owner,sessions:[{id:sessionId,title:'Production synthetic verified receipts',workspacePath:dir,
      createdAt:now,messages:[
        {id:turnId+':user',role:'user',content:'Synthetic fixture. No model call or external file.',createdAt:now},
        {id:turnId+':assistant',role:'assistant',content:'PRODUCTION_RECEIPTS_READY',createdAt:now+1,
          modelContext:{version:1,turnId,turnCompletedAt:now+1,verifiedLocalFiles}},
      ]}]})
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
  try{await runWorker();process.exit(0)}catch(error){console.error(error?.stack||error);process.exit(1)}
}
assert.equal(process.argv.length,2,'Use node scripts/verify-production-receipts.mjs after npm run build')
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
async function openReceipt(index){
  const [id,name]=files[index]
  const card=page.locator('[data-testid="artifact-open-card"][title="'+name+'"]')
  await card.waitFor({state:'visible',timeout:20000})
  const receiptPath='/api/local-files/verified/'+id
  const href=await card.getAttribute('href')
  assert.equal(new URL(href,origin).pathname,receiptPath,'must be actual verified receipt card')
  const responsePromise=page.waitForResponse(r=>new URL(r.url()).pathname===receiptPath&&r.request().method()==='GET',{timeout:20000})
  await card.click()
  await waitFor(()=>pane().count().then(n=>n===1),'no visible direct-file reader '+name)
  const active=page.locator('[data-testid="workspace-tab"][aria-selected="true"][data-kind="artifact"]')
  assert.equal(await active.getAttribute('aria-label'),name)
  assert.equal((await active.locator('[data-file-name]').textContent()).trim(),name)
  const response=await responsePromise
  assert.equal(response.status(),200,'receipt preview not 200')
  assert.ok((await response.body()).equals(await fs.readFile(path.join(fixtureDir,name))),'received bytes differ from generated fixture')
  return {path:receiptPath,status:response.status(),bytes:(await response.body()).length,mime:response.headers()['content-type']}
}
async function capturePdf(name,expectedColor,number){
  const canvas=pane().locator('canvas[data-testid="workspace-pdf-page"][data-ready="true"][data-page="'+number+'"]')
  await canvas.waitFor({state:'visible',timeout:35000})
  const stats=await waitFor(async()=>{
    const x=await canvas.evaluate(el=>{
      const rect=el.getBoundingClientRect(),p=el.closest('[data-testid="direct-file-pane"]').getBoundingClientRect()
      const data=el.getContext('2d').getImageData(0,0,el.width,el.height).data
      let red=0,blue=0,light=0,dark=0
      for(let i=0;i<data.length;i+=4){
        const [r,g,b,a]=[data[i],data[i+1],data[i+2],data[i+3]]
        if(a<200)continue
        if(r>150&&g<80&&b<100)red++
        if(r<80&&g<120&&b>150)blue++
        if(r>245&&g>245&&b>245)light++
        if(r<90&&g<90&&b<90)dark++
      }
      const total=el.width*el.height
      return {width:rect.width,height:rect.height,backingWidth:el.width,backingHeight:el.height,
        contained:rect.left>=p.left-2&&rect.right<=p.right+2,red:100*red/total,blue:100*blue/total,light:100*light/total,dark:100*dark/total}
    })
    return x.width>100&&x.height>60&&x.contained&&x.light>50&&x[expectedColor]>1&&x.dark>.02?x:false
  },'visible PDF page with actual text and '+expectedColor+' diagram')
  await page.screenshot({path:path.join(runRoot,name+'.png'),animations:'disabled'})
  await canvas.screenshot({path:path.join(runRoot,name+'-canvas.png')})
  return stats
}
try{
  assert.ok(await fs.stat(path.join(checkout,'dist','index.html')).then(s=>s.isFile()))
  child=spawn(process.execPath,[script,'--worker'],{cwd:checkout,env,windowsHide:true,stdio:['ignore','pipe','pipe','ipc']})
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
  await check('verified PDF receipt loads production worker and two painted pages at normal and narrow sizes',async()=>{
    const receipt=await openReceipt(0)
    assert.match(receipt.mime,/application\/pdf/)
    const normal=await capturePdf('verified-pdf-one','red',1)
    await page.setViewportSize({width:900,height:760})
    const narrow=await capturePdf('verified-pdf-one-narrow','red',1)
    await loc('workspace-pdf-next').click()
    const two=await capturePdf('verified-pdf-two-narrow','blue',2)
    assert.ok(normal.red>1&&two.red<.5&&two.blue>1&&normal.blue<.5,'wrong page pixels')
    assert.equal(await loc('workspace-pdf-page-number').inputValue(),'2')
    assert.ok(await loc('workspace-pdf-next').isDisabled())
    const worker=report.assets.find(a=>a.path==='/assets/'+workers[0])
    assert.ok(worker,'browser did not request the production worker')
    assert.match(worker.mime||'',/^(?:text|application)\/javascript(?:;|$)/i)
    return {receipt,normal,narrow,two,worker}
  })
  await page.setViewportSize({width:1440,height:900})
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
  if(report.fatal||report.checks.length!==5||report.checks.some(c=>!c.pass)||report.workerExit!==0)process.exitCode=1
}